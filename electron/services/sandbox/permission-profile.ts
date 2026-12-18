// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

export type HbsNetworkSandboxPolicy = 'restricted' | 'enabled'
export type HbsFileSystemAccessMode = 'read' | 'write' | 'deny'

export type HbsFileSystemSpecialPath =
  | { readonly kind: 'root' }
  | { readonly kind: 'minimal' }
  | { readonly kind: 'project_roots'; readonly subpath?: string }
  | { readonly kind: 'tmpdir' }
  | { readonly kind: 'slash_tmp' }
  | { readonly kind: 'unknown'; readonly path: string; readonly subpath?: string }

export type HbsFileSystemPath =
  | { readonly type: 'path'; readonly path: string }
  | { readonly type: 'glob_pattern'; readonly pattern: string }
  | { readonly type: 'special'; readonly value: Readonly<HbsFileSystemSpecialPath> }

export interface HbsFileSystemSandboxEntry {
  readonly path: Readonly<HbsFileSystemPath>
  readonly access: HbsFileSystemAccessMode
  readonly missing_path_behavior?: 'skip'
}

export type HbsManagedFileSystemPermissions =
  | {
      readonly type: 'restricted'
      /** Order is part of the PermissionProfile contract and is never sorted. */
      readonly entries: readonly Readonly<HbsFileSystemSandboxEntry>[]
      readonly glob_scan_max_depth?: number
    }
  | { readonly type: 'unrestricted' }

/** Current Codex tagged runtime PermissionProfile wire shape. */
export type HbsPermissionProfile =
  | {
      readonly type: 'managed'
      readonly file_system: Readonly<HbsManagedFileSystemPermissions>
      readonly network: HbsNetworkSandboxPolicy
    }
  | { readonly type: 'disabled' }
  | { readonly type: 'external'; readonly network: HbsNetworkSandboxPolicy }

/** Windows-local materialization matching ResolvedWindowsSandboxPermissions. */
export interface HbsWindowsResolvedSandboxPermissions {
  readonly file_system: Readonly<Extract<HbsManagedFileSystemPermissions, { type: 'restricted' }>>
  readonly network: HbsNetworkSandboxPolicy
  /** Roots used only to materialize :project_roots; command cwd is never inserted here. */
  readonly workspace_roots: readonly string[]
  /** TEMP/TMP capabilities stay distinct from ordinary writable roots. */
  readonly temporary_write_roots: readonly string[]
}

export type HbsPermissionProfileCompilation =
  | { readonly status: 'compiled'; readonly permissionProfile: Readonly<HbsPermissionProfile> }
  | {
      readonly status: 'invalid'
      readonly reasonCode: 'sandbox_permission_profile_invalid'
      readonly details: readonly string[]
    }

export type HbsWindowsPermissionResolution =
  | {
      readonly status: 'ready'
      readonly permissions: Readonly<HbsWindowsResolvedSandboxPermissions>
    }
  | {
      readonly status: 'unavailable'
      readonly reasonCode:
        | 'sandbox_permission_profile_invalid'
        | 'sandbox_policy_invalid_root'
        | 'windows_sandbox_managed_profile_required'
        | 'windows_sandbox_restricted_filesystem_required'
      readonly details: readonly string[]
    }

const PROJECT_ROOTS_GLOB_PREFIX = 'codex-project-roots://'

export function projectRootsGlobPattern(subpath: string): string {
  const canonical = canonicalRelativeSubpath(subpath)
  if (canonical === null || canonical === undefined) {
    throw new Error('sandbox_permission_profile_invalid')
  }
  return `${PROJECT_ROOTS_GLOB_PREFIX}${canonical}`
}

function pathApiFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizeSupportedWindowsDevicePath(value: string): string | undefined {
  if (!value.startsWith('\\\\?\\') && !value.startsWith('\\\\.\\')) return value
  const devicePath = value.slice(4)
  if (devicePath.startsWith('UNC\\')) {
    const uncPath = `\\\\${devicePath.slice(4)}`
    return /^\\\\[^\\]+\\[^\\]+(?:\\|$)/.test(uncPath) ? uncPath : undefined
  }
  return /^[a-zA-Z]:\\/.test(devicePath) ? devicePath : undefined
}

/**
 * Rejects relative, drive-relative, root-relative and raw Windows device paths.
 * Codex's supported `\\\\?\\`/`\\\\.\\` drive and UNC aliases are normalized
 * to ordinary drive/UNC paths before they cross the Host policy boundary.
 */
export function normalizeHostCanonicalAbsolutePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== 'string'
    || value.length === 0
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined
  if (platform !== 'win32') {
    if (!path.posix.isAbsolute(value)) return undefined
    return path.posix.normalize(value)
  }
  const candidate = value.replace(/\//g, '\\')
  const lowerCandidate = candidate.toLowerCase()
  if (
    lowerCandidate.startsWith('\\??\\')
    || lowerCandidate.startsWith('\\\\??\\')
  ) return undefined
  const supportedPath = normalizeSupportedWindowsDevicePath(candidate)
  if (!supportedPath
    || (!/^[a-zA-Z]:\\/.test(supportedPath) && !/^\\\\[^\\]+\\[^\\]+(?:\\|$)/.test(supportedPath))) {
    return undefined
  }
  const driveAbsolute = /^[a-zA-Z]:\\/.test(supportedPath)
  if (/[*?"<>|]/u.test(supportedPath)
    || supportedPath.slice(driveAbsolute ? 2 : 0).includes(':')) return undefined
  return path.win32.normalize(supportedPath)
}

/**
 * Canonicalizes a config-facing absolute glob without weakening ordinary path
 * validation. Codex permits glob metacharacters only for deny rules; callers
 * remain responsible for enforcing that access-mode restriction.
 */
export function normalizeHostCanonicalAbsoluteGlobPattern(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== 'string'
    || value.length === 0
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined
  if (platform !== 'win32') {
    if (!path.posix.isAbsolute(value)) return undefined
    return path.posix.normalize(value)
  }
  const candidate = value.replace(/\//g, '\\')
  const lowerCandidate = candidate.toLowerCase()
  if (lowerCandidate.startsWith('\\??\\') || lowerCandidate.startsWith('\\\\??\\')) {
    return undefined
  }
  const supportedPath = normalizeSupportedWindowsDevicePath(candidate)
  if (!supportedPath
    || (!/^[a-zA-Z]:\\/.test(supportedPath) && !/^\\\\[^\\]+\\[^\\]+(?:\\|$)/.test(supportedPath))) {
    return undefined
  }
  const driveAbsolute = /^[a-zA-Z]:\\/.test(supportedPath)
  if (/["<>|]/u.test(supportedPath)
    || supportedPath.slice(driveAbsolute ? 2 : 0).includes(':')) return undefined
  return path.win32.normalize(supportedPath)
}

export function comparisonPath(value: string, platform: NodeJS.Platform = process.platform) {
  const normalized = pathApiFor(platform).normalize(value)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function normalizeRoots(roots: readonly string[]) {
  const byKey = new Map<string, string>()
  for (const value of roots) {
    const root = normalizeHostCanonicalAbsolutePath(value)
    if (!root) throw new Error('sandbox_policy_invalid_root')
    if (!byKey.has(comparisonPath(root))) byKey.set(comparisonPath(root), root)
  }
  return Object.freeze([...byKey.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, root]) => root))
}

export function normalizeRootsPreservingOrder(roots: readonly string[]) {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const value of roots) {
    const root = normalizeHostCanonicalAbsolutePath(value)
    if (!root) throw new Error('sandbox_policy_invalid_root')
    const key = comparisonPath(root)
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(root)
  }
  return Object.freeze(normalized)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value)
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && keys.every((key) => allowed.has(key))
}

function canonicalRelativeSubpath(value: unknown): string | undefined | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || value.includes(':')) return null
  // Codex treats exact `.` as the base path, which is the absent-subpath wire form.
  if (value === '.') return undefined
  // Validate both path syntaxes because PermissionProfile is decoded before the
  // Windows backend materializes it. win32.parse also catches drive-relative C:foo.
  if (
    path.posix.isAbsolute(value)
    || path.win32.isAbsolute(value)
    || path.win32.parse(value).root.length > 0
  ) return null
  const components = value.split(/[\\/]+/).filter((component) => component.length > 0)
  if (
    components.length === 0
    || components.some((component) => component === '.' || component === '..')
  ) return null
  return value
}

function optionalSubpath(value: Record<string, unknown>): string | undefined | null {
  if (!Object.prototype.hasOwnProperty.call(value, 'subpath')) return undefined
  return canonicalRelativeSubpath(value.subpath)
}

function canonicalSpecialPath(value: unknown): Readonly<HbsFileSystemSpecialPath> | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined
  if (value.kind === 'root' || value.kind === 'minimal' || value.kind === 'tmpdir' || value.kind === 'slash_tmp') {
    return hasExactKeys(value, ['kind']) ? Object.freeze({ kind: value.kind }) : undefined
  }
  if (value.kind === 'project_roots' || value.kind === 'current_working_directory') {
    if (!hasExactKeys(value, ['kind'], ['subpath'])) return undefined
    const subpath = optionalSubpath(value)
    if (subpath === null) return undefined
    return Object.freeze({ kind: 'project_roots', ...(subpath === undefined ? {} : { subpath }) })
  }
  if (value.kind === 'unknown') {
    if (!hasExactKeys(value, ['kind', 'path'], ['subpath'])) return undefined
    if (typeof value.path !== 'string' || value.path.length === 0 || value.path.includes('\0')) return undefined
    const subpath = optionalSubpath(value)
    if (subpath === null) return undefined
    return Object.freeze({
      kind: 'unknown',
      path: value.path,
      ...(subpath === undefined ? {} : { subpath }),
    })
  }
  return undefined
}

function canonicalEntry(value: unknown): Readonly<HbsFileSystemSandboxEntry> | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ['path', 'access'], ['missing_path_behavior'])) {
    return undefined
  }
  const access = value.access === 'none' ? 'deny' : value.access
  if (access !== 'read' && access !== 'write' && access !== 'deny') return undefined
  if ('missing_path_behavior' in value && value.missing_path_behavior !== 'skip') return undefined
  if (!isRecord(value.path) || typeof value.path.type !== 'string') return undefined
  let entryPath: Readonly<HbsFileSystemPath> | undefined
  if (value.path.type === 'path' && hasExactKeys(value.path, ['type', 'path'])) {
    const normalized = normalizeHostCanonicalAbsolutePath(value.path.path)
    if (!normalized || normalized !== value.path.path) return undefined
    entryPath = Object.freeze({ type: 'path', path: normalized })
  } else if (value.path.type === 'glob_pattern' && hasExactKeys(value.path, ['type', 'pattern'])) {
    if (typeof value.path.pattern !== 'string' || value.path.pattern.length === 0 || value.path.pattern.includes('\0')) {
      return undefined
    }
    if (access !== 'deny') return undefined
    if (value.path.pattern.startsWith(PROJECT_ROOTS_GLOB_PREFIX)) {
      const subpath = canonicalRelativeSubpath(value.path.pattern.slice(PROJECT_ROOTS_GLOB_PREFIX.length))
      // This symbolic form is emitted only for an actual descendant glob. A base
      // path uses a Special project_roots entry instead.
      if (subpath === null || subpath === undefined) return undefined
    }
    entryPath = Object.freeze({ type: 'glob_pattern', pattern: value.path.pattern })
  } else if (value.path.type === 'special' && hasExactKeys(value.path, ['type', 'value'])) {
    const special = canonicalSpecialPath(value.path.value)
    if (!special) return undefined
    entryPath = Object.freeze({ type: 'special', value: special })
  }
  if (!entryPath) return undefined
  return Object.freeze({
    path: entryPath,
    access,
    ...('missing_path_behavior' in value ? { missing_path_behavior: 'skip' as const } : {}),
  })
}

function canonicalManagedFileSystem(value: unknown): Readonly<HbsManagedFileSystemPermissions> | undefined {
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'unrestricted') {
    return hasExactKeys(value, ['type']) ? Object.freeze({ type: 'unrestricted' }) : undefined
  }
  if (value.type !== 'restricted' || !hasExactKeys(value, ['type', 'entries'], ['glob_scan_max_depth'])) {
    return undefined
  }
  if (!Array.isArray(value.entries)) return undefined
  const entries: Readonly<HbsFileSystemSandboxEntry>[] = []
  for (const candidate of value.entries) {
    const entry = canonicalEntry(candidate)
    if (!entry) return undefined
    entries.push(entry)
  }
  if (
    'glob_scan_max_depth' in value
    && (!Number.isSafeInteger(value.glob_scan_max_depth) || Number(value.glob_scan_max_depth) <= 0)
  ) return undefined
  return Object.freeze({
    type: 'restricted',
    entries: Object.freeze(entries),
    ...('glob_scan_max_depth' in value
      ? { glob_scan_max_depth: Number(value.glob_scan_max_depth) }
      : {}),
  })
}

function canonicalPermissionProfile(value: unknown): Readonly<HbsPermissionProfile> | undefined {
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'disabled') {
    return hasExactKeys(value, ['type']) ? Object.freeze({ type: 'disabled' }) : undefined
  }
  if (value.type === 'external') {
    if (!hasExactKeys(value, ['type', 'network'])) return undefined
    if (value.network !== 'restricted' && value.network !== 'enabled') return undefined
    return Object.freeze({ type: 'external', network: value.network })
  }
  if (value.type !== 'managed' || !hasExactKeys(value, ['type', 'file_system', 'network'])) {
    return undefined
  }
  if (value.network !== 'restricted' && value.network !== 'enabled') return undefined
  const fileSystem = canonicalManagedFileSystem(value.file_system)
  if (!fileSystem) return undefined
  return Object.freeze({ type: 'managed', file_system: fileSystem, network: value.network })
}

export function compileHbsPermissionProfile(value: unknown): HbsPermissionProfileCompilation {
  const permissionProfile = canonicalPermissionProfile(value)
  if (!permissionProfile) {
    return Object.freeze({
      status: 'invalid',
      reasonCode: 'sandbox_permission_profile_invalid',
      details: Object.freeze(['permission_profile_must_match_current_tagged_codex_shape']),
    })
  }
  return Object.freeze({ status: 'compiled', permissionProfile })
}

function cloneEntryWithPath(
  entry: Readonly<HbsFileSystemSandboxEntry>,
  entryPath: Readonly<HbsFileSystemPath>,
): Readonly<HbsFileSystemSandboxEntry> {
  return Object.freeze({
    path: entryPath,
    access: entry.access,
    ...(entry.missing_path_behavior === undefined
      ? {}
      : { missing_path_behavior: entry.missing_path_behavior }),
  })
}

function materializeProjectRootSubpath(
  root: string,
  subpath: string,
  kind: 'authority' | 'glob' = 'authority',
): string {
  const pathApi = pathApiFor(process.platform)
  const candidate = pathApi.resolve(root, subpath)
  const resolved = kind === 'authority'
    ? normalizeHostCanonicalAbsolutePath(candidate)
    : pathApi.normalize(candidate)
  if (!resolved) throw new Error('sandbox_policy_invalid_root')
  const relative = pathApi.relative(root, resolved)
  if (
    pathApi.isAbsolute(relative)
    || relative === '..'
    || relative.startsWith(`..${pathApi.sep}`)
  ) throw new Error('sandbox_policy_invalid_root')
  return resolved
}

export function materializeProjectRoots(
  fileSystem: Readonly<Extract<HbsManagedFileSystemPermissions, { type: 'restricted' }>>,
  workspaceRoots: readonly string[],
): Readonly<Extract<HbsManagedFileSystemPermissions, { type: 'restricted' }>> {
  const entries: Readonly<HbsFileSystemSandboxEntry>[] = []
  for (const entry of fileSystem.entries) {
    if (entry.path.type === 'special' && entry.path.value.kind === 'project_roots') {
      for (const root of workspaceRoots) {
        const resolved = entry.path.value.subpath === undefined
          ? root
          : materializeProjectRootSubpath(root, entry.path.value.subpath)
        entries.push(cloneEntryWithPath(entry, Object.freeze({ type: 'path', path: resolved })))
      }
      continue
    }
    if (entry.path.type === 'glob_pattern' && entry.path.pattern.startsWith(PROJECT_ROOTS_GLOB_PREFIX)) {
      const subpath = entry.path.pattern.slice(PROJECT_ROOTS_GLOB_PREFIX.length)
      for (const root of workspaceRoots) {
        entries.push(cloneEntryWithPath(entry, Object.freeze({
          type: 'glob_pattern',
          pattern: materializeProjectRootSubpath(root, subpath, 'glob'),
        })))
      }
      continue
    }
    entries.push(entry)
  }
  return Object.freeze({
    type: 'restricted',
    entries: Object.freeze(entries),
    ...(fileSystem.glob_scan_max_depth === undefined
      ? {}
      : { glob_scan_max_depth: fileSystem.glob_scan_max_depth }),
  })
}

function hasWritableTmpdirEntry(
  fileSystem: Readonly<Extract<HbsManagedFileSystemPermissions, { type: 'restricted' }>>,
): boolean {
  return fileSystem.entries.some((candidate) => (
    candidate.access === 'write'
    && candidate.path.type === 'special'
    && candidate.path.value.kind === 'tmpdir'
  ))
}

/** Mirrors the Windows resolver: only managed + restricted profiles are enforceable. */
export function resolveHbsPermissionProfileForWindows(input: {
  readonly permissionProfile: unknown
  readonly workspaceRoots?: readonly string[]
  readonly temporaryWriteRoots?: readonly string[]
}): HbsWindowsPermissionResolution {
  const compilation = compileHbsPermissionProfile(input.permissionProfile)
  if (compilation.status === 'invalid') return Object.freeze({
    status: 'unavailable',
    reasonCode: compilation.reasonCode,
    details: compilation.details,
  })
  const profile = compilation.permissionProfile
  if (profile.type !== 'managed') return Object.freeze({
    status: 'unavailable',
    reasonCode: 'windows_sandbox_managed_profile_required',
    details: Object.freeze([`profile_type:${profile.type}`]),
  })
  if (profile.file_system.type !== 'restricted') return Object.freeze({
    status: 'unavailable',
    reasonCode: 'windows_sandbox_restricted_filesystem_required',
    details: Object.freeze(['managed_file_system_type:unrestricted']),
  })
  try {
    const workspaceRoots = normalizeRootsPreservingOrder(input.workspaceRoots ?? [])
    // Codex Windows maps TEMP/TMP only for an explicit writable :tmpdir.
    // :slash_tmp is a Unix special path and does not grant Windows temp roots.
    const temporaryWriteRoots = hasWritableTmpdirEntry(profile.file_system)
      ? normalizeRootsPreservingOrder(input.temporaryWriteRoots ?? [])
      : Object.freeze([])
    return Object.freeze({
      status: 'ready',
      permissions: Object.freeze({
        file_system: materializeProjectRoots(profile.file_system, workspaceRoots),
        network: profile.network,
        workspace_roots: workspaceRoots,
        temporary_write_roots: temporaryWriteRoots,
      }),
    })
  } catch {
    return Object.freeze({
      status: 'unavailable',
      reasonCode: 'sandbox_policy_invalid_root',
      details: Object.freeze(['roots_must_be_host_canonical_absolute_non_device_paths']),
    })
  }
}

/** Selects the Windows token family from materialized, not merely requested, writes. */
export function hbsWindowsPermissionsHaveWritableRoots(
  permissions: Readonly<HbsWindowsResolvedSandboxPermissions>,
): boolean {
  const entries = permissions.file_system.entries
  const exactPathWrite = entries.some((candidate) => {
    if (candidate.access !== 'write' || candidate.path.type !== 'path') return false
    const candidatePath = candidate.path.path
    return !entries.some((override) => (
      override.access === 'deny'
      && override.path.type === 'path'
      && comparisonPath(override.path.path) === comparisonPath(candidatePath)
    ))
  })
  if (exactPathWrite) return true
  const rootWrite = entries.some((candidate) => (
    candidate.access === 'write'
    && candidate.path.type === 'special'
    && candidate.path.value.kind === 'root'
  ))
  if (rootWrite) return true
  return permissions.temporary_write_roots.length > 0
    && entries.some((candidate) => (
      candidate.access === 'write'
      && candidate.path.type === 'special'
      && candidate.path.value.kind === 'tmpdir'
    ))
}

function isCanonicalUniquePathArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.every((entry) => (
    typeof entry === 'string' && normalizeHostCanonicalAbsolutePath(entry) === entry
  ))) return false
  const keys = value.map((entry) => comparisonPath(entry))
  return new Set(keys).size === keys.length
}

export function isCanonicalHbsWindowsResolvedSandboxPermissions(
  value: unknown,
): value is HbsWindowsResolvedSandboxPermissions {
  if (!isRecord(value) || !hasExactKeys(value, [
    'file_system', 'network', 'workspace_roots', 'temporary_write_roots',
  ])) return false
  if (value.network !== 'restricted' && value.network !== 'enabled') return false
  if (!isCanonicalUniquePathArray(value.workspace_roots)
    || !isCanonicalUniquePathArray(value.temporary_write_roots)) {
    return false
  }
  const fileSystem = canonicalManagedFileSystem(value.file_system)
  try {
    return fileSystem?.type === 'restricted'
      && JSON.stringify(fileSystem) === JSON.stringify(value.file_system)
  } catch {
    return false
  }
}

/**
 * Metadata namespaces that stay read-only under a writable workspace root.
 * `.git`/`.agents`/`.codex` mirror Codex stable; `.hongbaoshu` is an intentional
 * HBS addition. Structured workspace file tools refuse the same names.
 */
export const PROTECTED_WORKSPACE_METADATA_NAMES = Object.freeze(
  ['.git', '.agents', '.codex', '.hongbaoshu'] as const,
)

/** Validates the ordered built-in workspace-write PermissionProfile tail. */
export function isCanonicalHbsWorkspaceTail(
  entries: readonly Readonly<HbsFileSystemSandboxEntry>[],
): boolean {
  const metadataNames = PROTECTED_WORKSPACE_METADATA_NAMES
  let metadataIndex = 0
  let phase: 'write' | 'metadata' | 'read' = 'write'
  const writeKeys = new Set<string>()
  let previousReadKey = ''
  for (const candidate of entries) {
    if (
      phase === 'write'
      && candidate.path.type === 'path'
      && candidate.access === 'write'
      && candidate.missing_path_behavior === undefined
    ) {
      const key = comparisonPath(candidate.path.path)
      if (writeKeys.has(key)) return false
      writeKeys.add(key)
      continue
    }
    if (metadataIndex < metadataNames.length) {
      phase = 'metadata'
      const expected = metadataNames[metadataIndex]
      if (
        candidate.path.type !== 'special'
        || candidate.path.value.kind !== 'project_roots'
        || candidate.path.value.subpath !== expected
        || candidate.access !== 'read'
        || candidate.missing_path_behavior !== 'skip'
      ) return false
      metadataIndex += 1
      continue
    }
    phase = 'read'
    if (
      candidate.path.type !== 'path'
      || candidate.access !== 'read'
      || candidate.missing_path_behavior !== 'skip'
    ) return false
    const key = comparisonPath(candidate.path.path)
    if (previousReadKey && previousReadKey >= key) return false
    previousReadKey = key
  }
  return metadataIndex === metadataNames.length
}

export function special(kind: HbsFileSystemSpecialPath['kind']): Readonly<HbsFileSystemPath> {
  return Object.freeze({ type: 'special', value: Object.freeze({ kind }) }) as HbsFileSystemPath
}

export function projectRootsSpecial(subpath: string): Readonly<HbsFileSystemPath> {
  return Object.freeze({
    type: 'special',
    value: Object.freeze({ kind: 'project_roots', subpath }),
  })
}

export function entry(
  entryPath: Readonly<HbsFileSystemPath>,
  access: HbsFileSystemAccessMode,
  missingPathBehavior?: 'skip',
): Readonly<HbsFileSystemSandboxEntry> {
  return Object.freeze({
    path: entryPath,
    access,
    ...(missingPathBehavior === undefined ? {} : { missing_path_behavior: missingPathBehavior }),
  })
}

export function pathEntry(root: string, access: HbsFileSystemAccessMode) {
  return entry(Object.freeze({ type: 'path', path: root }), access)
}
