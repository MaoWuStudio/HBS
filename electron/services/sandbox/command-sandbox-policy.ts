// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  hbsWindowsPermissionsHaveWritableRoots,
  comparisonPath,
  compileHbsPermissionProfile,
  entry,
  hasExactKeys,
  isCanonicalHbsWindowsResolvedSandboxPermissions,
  isCanonicalHbsWorkspaceTail,
  isRecord,
  normalizeHostCanonicalAbsolutePath,
  normalizeRoots,
  normalizeRootsPreservingOrder,
  pathEntry,
  projectRootsSpecial,
  PROTECTED_WORKSPACE_METADATA_NAMES,
  resolveHbsPermissionProfileForWindows,
  special,
  type HbsFileSystemSandboxEntry,
  type HbsManagedFileSystemPermissions,
  type HbsNetworkSandboxPolicy,
  type HbsPermissionProfile,
  type HbsWindowsResolvedSandboxPermissions,
} from './permission-profile'

export {
  compileHbsPermissionProfile,
  normalizeHostCanonicalAbsolutePath,
  resolveHbsPermissionProfileForWindows
} from './permission-profile'
export type {
  HbsFileSystemAccessMode,
  HbsFileSystemPath,
  HbsFileSystemSandboxEntry,
  HbsFileSystemSpecialPath,
  HbsManagedFileSystemPermissions,
  HbsNetworkSandboxPolicy,
  HbsPermissionProfile,
  HbsPermissionProfileCompilation,
  HbsWindowsPermissionResolution,
  HbsWindowsResolvedSandboxPermissions
} from './permission-profile'

/** User-facing built-ins. They compile into the canonical PermissionProfile below. */
export type CommandSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type HbsNativeWindowsSandboxImplementation = 'elevated' | 'unelevated'

export interface CommandSandboxWritableRoot {
  readonly root: string
  /** Only concrete paths that existed while the Host compiled the policy. */
  readonly readOnlySubpaths: readonly string[]
}

/** Built-in compatibility projection; the PermissionProfile remains authoritative. */
export interface CommandSandboxFilesystemPolicy {
  /** Never native authority; `permission-profile` is intentionally fail-closed for legacy callers. */
  readonly authority: 'derived_preflight_only'
  readonly projection:
    | 'built_in_exact'
    | 'permission_profile_fail_closed'
    | 'permission_profile_full_access'
  readonly readAccess: 'full' | 'profile'
  readonly writeAccess: 'none' | 'roots' | 'full'
  readonly writableRoots: readonly Readonly<CommandSandboxWritableRoot>[]
}

export interface CommandSandboxNetworkPolicy {
  readonly access: HbsNetworkSandboxPolicy
}

export interface CommandSandboxPolicy {
  /** Schema 3 makes the canonical PermissionProfile + Windows tuple the only native authority. */
  readonly schemaVersion: 3
  readonly source: 'codex_compatible_command_sandbox_policy'
  readonly profileKind: 'built-in' | 'permission-profile'
  readonly mode: CommandSandboxMode
  readonly permissionProfile: Readonly<HbsPermissionProfile>
  readonly windows: Readonly<HbsWindowsResolvedSandboxPermissions> | null
  /** Derived compatibility/preflight view. Native enforcement must ignore this field. */
  readonly filesystem: Readonly<CommandSandboxFilesystemPolicy>
  readonly network: Readonly<CommandSandboxNetworkPolicy>
  /** HBS launch binding: `sha256:<hex>` of the canonical payload excluding this field. */
  readonly policySha256: string
}

export type CommandSandboxBackendKind =
  | 'codex-compatible-native'
  | 'linux-bubblewrap'
  | 'explicit-host-full-access'
  | 'unsupported'

export interface CommandSandboxBackendCapability {
  readonly kind: CommandSandboxBackendKind
  readonly available: boolean
  readonly supportedModes: readonly CommandSandboxMode[]
  readonly filesystemEnforcement: 'enforced' | 'not_enforced'
  /** Unelevated Codex uses process-environment controls, not an OS network boundary. */
  readonly networkEnforcement: 'enforced' | 'environment_restricted' | 'not_enforced'
  readonly processTreeEnforcement: 'enforced' | 'not_enforced'
  readonly unavailableReasons: readonly string[]
}

export type CommandSandboxPolicyCompilation =
  | { readonly status: 'compiled'; readonly policy: Readonly<CommandSandboxPolicy> }
  | {
      readonly status: 'invalid'
      readonly reasonCode:
        | 'sandbox_policy_invalid_root'
        | 'sandbox_policy_workspace_roots_required'
        | 'sandbox_permission_profile_invalid'
      readonly details: readonly string[]
    }

export type CommandSandboxPermissionProfileCompilation =
  | { readonly status: 'compiled'; readonly policy: Readonly<CommandSandboxPolicy> }
  | {
      readonly status: 'invalid'
      readonly reasonCode: 'sandbox_permission_profile_invalid' | 'sandbox_policy_invalid_root'
      readonly details: readonly string[]
    }
  | {
      readonly status: 'unavailable'
      readonly reasonCode:
        | 'windows_sandbox_managed_profile_required'
        | 'windows_sandbox_restricted_filesystem_required'
      readonly details: readonly string[]
    }

export type CommandSandboxPolicyResolution =
  | {
      readonly status: 'ready'
      readonly policy: Readonly<CommandSandboxPolicy>
      readonly backend: Readonly<CommandSandboxBackendCapability>
      readonly canFallbackToUnsandboxed: false
    }
  | {
      readonly status: 'unavailable'
      readonly reasonCode:
        | 'sandbox_backend_unavailable'
        | 'sandbox_mode_not_supported'
        | 'sandbox_policy_binding_invalid'
      readonly details: readonly string[]
      readonly canFallbackToUnsandboxed: false
    }

const MAX_GIT_POINTER_BYTES = 64 * 1024

function isDirectory(targetPath: string): boolean {
  try { return statSync(targetPath).isDirectory() } catch { return false }
}

function isFile(targetPath: string): boolean {
  try { return statSync(targetPath).isFile() } catch { return false }
}

function resolveGitPointerTarget(gitPath: string): string | undefined {
  let descriptor: number | undefined
  try {
    descriptor = openSync(gitPath, 'r')
    const stats = fstatSync(descriptor)
    if (!stats.isFile() || stats.size > MAX_GIT_POINTER_BYTES) return undefined
    const buffer = Buffer.alloc(stats.size)
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0)
    const contents = buffer.subarray(0, bytesRead).toString('utf8').trim()
    const separator = contents.indexOf(':')
    if (separator < 0 || contents.slice(0, separator).trim() !== 'gitdir') return undefined
    const target = contents.slice(separator + 1).trim()
    if (!target || target.includes('\0')) return undefined
    const resolved = normalizeHostCanonicalAbsolutePath(path.resolve(path.dirname(gitPath), target))
    return resolved && (isDirectory(resolved) || isFile(resolved)) ? resolved : undefined
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor) } catch { /* Native enforcement revalidates this snapshot. */ }
    }
  }
}

/**
 * Mirrors Codex's default read-only subpaths for a writable root, plus HBS's
 * own `.hongbaoshu` metadata namespace.
 *
 * Missing metadata is intentionally omitted and never materialized. A `.git`
 * file remains protected even when its `gitdir:` pointer is malformed or its
 * target is missing; a valid existing target is protected as well.
 */
export function resolveHbsWorkspaceMetadataReadOnlySubpaths(
  root: string,
): readonly string[] {
  const subpaths: string[] = []
  const gitPath = path.join(root, '.git')
  if (isDirectory(gitPath) || isFile(gitPath)) {
    const gitTarget = isFile(gitPath) ? resolveGitPointerTarget(gitPath) : undefined
    if (gitTarget) subpaths.push(gitTarget)
    subpaths.push(gitPath)
  }
  for (const name of PROTECTED_WORKSPACE_METADATA_NAMES) {
    if (name === '.git') continue
    const candidate = path.join(root, name)
    if (isDirectory(candidate)) subpaths.push(candidate)
  }
  return normalizeRoots(subpaths)
}

function buildCompatibilityFilesystem(input: {
  readonly mode: CommandSandboxMode
  readonly ordinaryRoots: readonly string[]
  readonly temporaryRoots: readonly string[]
  readonly readOnlySubpathsByRoot: readonly Readonly<{
    readonly root: string
    readonly paths: readonly string[]
  }>[]
}): Readonly<CommandSandboxFilesystemPolicy> {
  if (input.mode !== 'workspace-write') return Object.freeze({
    authority: 'derived_preflight_only',
    projection: 'built_in_exact',
    readAccess: 'full',
    writeAccess: input.mode === 'danger-full-access' ? 'full' : 'none',
    writableRoots: Object.freeze([]),
  })
  const ordinary = new Set(input.ordinaryRoots.map((root) => comparisonPath(root)))
  const rootPaths = normalizeRoots([...input.ordinaryRoots, ...input.temporaryRoots])
  const writableSet = new Set(rootPaths.map((root) => comparisonPath(root)))
  return Object.freeze({
    authority: 'derived_preflight_only',
    projection: 'built_in_exact',
    readAccess: 'full',
    writeAccess: 'roots',
    writableRoots: Object.freeze(rootPaths.map((root) => Object.freeze({
      root,
      readOnlySubpaths: ordinary.has(comparisonPath(root))
        ? Object.freeze(input.readOnlySubpathsByRoot
            .find((candidate) => comparisonPath(candidate.root) === comparisonPath(root))
            ?.paths.filter((candidate) => !writableSet.has(comparisonPath(candidate))) ?? [])
        : Object.freeze([]),
    }))),
  })
}

function invalidCompilation(
  reasonCode: Extract<CommandSandboxPolicyCompilation, { status: 'invalid' }>['reasonCode'],
  details: readonly string[],
): CommandSandboxPolicyCompilation {
  return Object.freeze({ status: 'invalid', reasonCode, details: Object.freeze([...details]) })
}

function buildBuiltInPolicy(input: {
  readonly mode: CommandSandboxMode
  readonly workspaceRoots: readonly string[]
  readonly externalRoots: readonly string[]
  readonly temporaryRoots: readonly string[]
  readonly network: HbsNetworkSandboxPolicy
  readonly excludeTmpdirEnvVar: boolean
  readonly excludeSlashTmp: boolean
}): Readonly<CommandSandboxPolicy> {
  let permissionProfile: Readonly<HbsPermissionProfile>
  let windows: Readonly<HbsWindowsResolvedSandboxPermissions> | null = null
  const ordinaryRoots = normalizeRoots([...input.workspaceRoots, ...input.externalRoots])
  const temporaryRoots = input.excludeTmpdirEnvVar ? Object.freeze([]) : input.temporaryRoots
  const workspaceKeys = new Set(input.workspaceRoots.map((root) => comparisonPath(root)))
  const symbolicWorkspaceMetadata = input.workspaceRoots.flatMap((root) => (
    PROTECTED_WORKSPACE_METADATA_NAMES.map((name) => path.join(root, name))
  ))
  const readOnlySubpathsByRoot = ordinaryRoots.map((root) => {
    const concrete = resolveHbsWorkspaceMetadataReadOnlySubpaths(root)
    return Object.freeze({
      root,
      paths: workspaceKeys.has(comparisonPath(root))
        ? normalizeRoots([
            ...PROTECTED_WORKSPACE_METADATA_NAMES.map((name) => path.join(root, name)),
            ...concrete,
          ])
        : concrete,
    })
  })
  if (input.mode === 'danger-full-access') {
    permissionProfile = Object.freeze({ type: 'disabled' })
  } else {
    const entries: Readonly<HbsFileSystemSandboxEntry>[] = [entry(special('root'), 'read')]
    if (input.mode === 'workspace-write') {
      entries.push(entry(special('project_roots'), 'write'))
      if (!input.excludeSlashTmp) entries.push(entry(special('slash_tmp'), 'write'))
      if (!input.excludeTmpdirEnvVar) entries.push(entry(special('tmpdir'), 'write'))
      entries.push(...input.externalRoots.map((root) => pathEntry(root, 'write')))
      // Current Codex carries these symbolic guards in the profile. On Windows,
      // `skip` means an existing metadata path is enforced while a missing path
      // is omitted; this does not reserve or pre-create a future metadata path.
      for (const name of PROTECTED_WORKSPACE_METADATA_NAMES) {
        entries.push(entry(projectRootsSpecial(name), 'read', 'skip'))
      }
      const readOnlySubpaths = normalizeRoots(readOnlySubpathsByRoot.flatMap((entry) => entry.paths))
      const writablePaths = new Set(
        [...ordinaryRoots, ...temporaryRoots].map((root) => comparisonPath(root)),
      )
      const symbolicWorkspaceMetadataKeys = new Set(
        symbolicWorkspaceMetadata.map((candidate) => comparisonPath(candidate)),
      )
      entries.push(...readOnlySubpaths
        .filter((candidate) => (
          !writablePaths.has(comparisonPath(candidate))
          && !symbolicWorkspaceMetadataKeys.has(comparisonPath(candidate))
        ))
        .map((candidate) => entry(
          Object.freeze({ type: 'path', path: candidate }),
          'read',
          'skip',
        )))
    }
    permissionProfile = Object.freeze({
      type: 'managed',
      file_system: Object.freeze({ type: 'restricted', entries: Object.freeze(entries) }),
      network: input.network,
    })
    const resolved = resolveHbsPermissionProfileForWindows({
      permissionProfile,
      workspaceRoots: input.workspaceRoots,
      temporaryWriteRoots: temporaryRoots,
    })
    if (resolved.status !== 'ready') throw new Error(resolved.reasonCode)
    windows = resolved.permissions
  }
  const filesystem = buildCompatibilityFilesystem({
    mode: input.mode,
    ordinaryRoots,
    temporaryRoots,
    readOnlySubpathsByRoot,
  })
  const network = Object.freeze({ access: input.mode === 'danger-full-access' ? 'enabled' : input.network })
  const unhashed = {
    schemaVersion: 3 as const,
    source: 'codex_compatible_command_sandbox_policy' as const,
    profileKind: 'built-in' as const,
    mode: input.mode,
    permissionProfile,
    windows,
    filesystem,
    network,
    policySha256: '',
  }
  return Object.freeze({ ...unhashed, policySha256: computeCommandSandboxPolicySha256(unhashed) })
}

/** Compiles a built-in selection through the same canonical PermissionProfile contract. */
export function compileCommandSandboxPolicy(input: {
  readonly mode: CommandSandboxMode
  readonly workspaceRoots?: readonly string[]
  readonly externalWriteRoots?: readonly string[]
  readonly temporaryWriteRoots?: readonly string[]
  readonly networkAccess?: boolean
  readonly excludeTmpdirEnvVar?: boolean
  readonly excludeSlashTmp?: boolean
}): CommandSandboxPolicyCompilation {
  try {
    if (input.mode === 'workspace-write' && (input.workspaceRoots?.length ?? 0) === 0) {
      return invalidCompilation('sandbox_policy_workspace_roots_required', [
        'workspace_write_requires_session_workspace_root',
      ])
    }
    const workspaceRoots = input.mode === 'workspace-write'
      ? normalizeRootsPreservingOrder(input.workspaceRoots ?? [])
      : []
    const externalRoots = input.mode === 'workspace-write'
      ? normalizeRootsPreservingOrder(input.externalWriteRoots ?? [])
      : []
    const temporaryRoots = input.mode === 'workspace-write' && input.excludeTmpdirEnvVar !== true
      ? normalizeRootsPreservingOrder(input.temporaryWriteRoots ?? [])
      : []
    return Object.freeze({
      status: 'compiled',
      policy: buildBuiltInPolicy({
        mode: input.mode,
        workspaceRoots,
        externalRoots,
        temporaryRoots,
        network: input.networkAccess === true ? 'enabled' : 'restricted',
        excludeTmpdirEnvVar: input.excludeTmpdirEnvVar === true,
        excludeSlashTmp: input.excludeSlashTmp === true,
      }),
    })
  } catch (error) {
    return invalidCompilation(
      error instanceof Error && error.message === 'sandbox_permission_profile_invalid'
        ? 'sandbox_permission_profile_invalid'
        : 'sandbox_policy_invalid_root',
      ['roots_must_be_host_canonical_absolute_non_device_paths'],
    )
  }
}

function profileCompilationUnavailable(
  reasonCode: Extract<CommandSandboxPermissionProfileCompilation, { status: 'unavailable' }>['reasonCode'],
  details: readonly string[],
): CommandSandboxPermissionProfileCompilation {
  return Object.freeze({
    status: 'unavailable',
    reasonCode,
    details: Object.freeze([...details]),
  })
}

function buildPermissionProfilePolicy(input: {
  readonly permissionProfile: Readonly<
    | Extract<HbsPermissionProfile, { type: 'disabled' }>
    | (Extract<HbsPermissionProfile, { type: 'managed' }> & {
        readonly file_system: Readonly<
          Extract<HbsManagedFileSystemPermissions, { type: 'restricted' }>
        >
      })
  >
  readonly windows: Readonly<HbsWindowsResolvedSandboxPermissions> | null
}): Readonly<CommandSandboxPolicy> {
  const fullAccess = input.permissionProfile.type === 'disabled'
  const mode: CommandSandboxMode = fullAccess
    ? 'danger-full-access'
    : input.windows && hbsWindowsPermissionsHaveWritableRoots(input.windows)
      ? 'workspace-write'
      : 'read-only'
  const filesystem: Readonly<CommandSandboxFilesystemPolicy> = fullAccess
    ? Object.freeze({
        authority: 'derived_preflight_only',
        projection: 'permission_profile_full_access',
        readAccess: 'full',
        writeAccess: 'full',
        writableRoots: Object.freeze([]),
      })
    : Object.freeze({
        authority: 'derived_preflight_only',
        projection: 'permission_profile_fail_closed',
        readAccess: 'profile',
        writeAccess: 'none',
        writableRoots: Object.freeze([]),
      })
  const network = Object.freeze({
    access: fullAccess ? 'enabled' as const : input.permissionProfile.network,
  })
  const unhashed = {
    schemaVersion: 3 as const,
    source: 'codex_compatible_command_sandbox_policy' as const,
    profileKind: 'permission-profile' as const,
    mode,
    permissionProfile: input.permissionProfile,
    windows: input.windows,
    filesystem,
    network,
    policySha256: '',
  }
  return Object.freeze({
    ...unhashed,
    policySha256: computeCommandSandboxPolicySha256(unhashed),
  })
}

/**
 * Compiles the current tagged Codex PermissionProfile into an executable Host policy.
 * Managed+Restricted maps to native Windows enforcement, Disabled maps only to the
 * existing explicit Full Access route, and all other valid tags fail closed.
 */
export function compileCommandSandboxPermissionProfile(input: {
  readonly permissionProfile: unknown
  readonly workspaceRoots?: readonly string[]
  /** Host TEMP/TMP values. Used only when the profile explicitly writes :tmpdir. */
  readonly temporaryWriteRoots?: readonly string[]
}): CommandSandboxPermissionProfileCompilation {
  const compilation = compileHbsPermissionProfile(input.permissionProfile)
  if (compilation.status === 'invalid') return compilation
  const permissionProfile = compilation.permissionProfile
  if (permissionProfile.type === 'external') {
    return profileCompilationUnavailable(
      'windows_sandbox_managed_profile_required',
      ['profile_type:external'],
    )
  }
  if (
    permissionProfile.type === 'managed'
    && permissionProfile.file_system.type === 'unrestricted'
  ) {
    return profileCompilationUnavailable(
      'windows_sandbox_restricted_filesystem_required',
      ['managed_file_system_type:unrestricted'],
    )
  }
  if (permissionProfile.type === 'disabled') {
    return Object.freeze({
      status: 'compiled',
      policy: buildPermissionProfilePolicy({ permissionProfile, windows: null }),
    })
  }
  const resolution = resolveHbsPermissionProfileForWindows({
    permissionProfile,
    workspaceRoots: input.workspaceRoots,
    temporaryWriteRoots: input.temporaryWriteRoots,
  })
  if (resolution.status === 'unavailable') {
    if (resolution.reasonCode === 'sandbox_policy_invalid_root') {
      return Object.freeze({
        status: 'invalid',
        reasonCode: resolution.reasonCode,
        details: resolution.details,
      })
    }
    return profileCompilationUnavailable(
      resolution.reasonCode === 'windows_sandbox_restricted_filesystem_required'
        ? resolution.reasonCode
        : 'windows_sandbox_managed_profile_required',
      resolution.details,
    )
  }
  return Object.freeze({
    status: 'compiled',
    policy: buildPermissionProfilePolicy({
      permissionProfile: permissionProfile as typeof permissionProfile & {
        readonly file_system: Readonly<
          Extract<HbsManagedFileSystemPermissions, { type: 'restricted' }>
        >
      },
      windows: resolution.permissions,
    }),
  })
}

function payloadFromPolicy(policy: Readonly<CommandSandboxPolicy>): unknown {
  return {
    schemaVersion: policy.schemaVersion,
    source: policy.source,
    profileKind: policy.profileKind,
    mode: policy.mode,
    permissionProfile: policy.permissionProfile,
    windows: policy.windows,
    filesystem: policy.filesystem,
    network: policy.network,
  }
}

/** Stable binding representation; ordered permission entries remain ordered. */
export function serializeCommandSandboxPolicy(policy: Readonly<CommandSandboxPolicy>): string {
  return JSON.stringify(payloadFromPolicy(policy))
}

export function computeCommandSandboxPolicySha256(policy: Readonly<CommandSandboxPolicy>): string {
  const digest = createHash('sha256').update(serializeCommandSandboxPolicy(policy), 'utf8').digest('hex')
  return `sha256:${digest}`
}

function canonicalJson(value: unknown): string | undefined {
  try { return JSON.stringify(value) } catch { return undefined }
}

function isCanonicalSortedPathArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.every((entry) => (
    typeof entry === 'string' && normalizeHostCanonicalAbsolutePath(entry) === entry
  ))) return false
  const keys = value.map((entry) => comparisonPath(entry))
  return new Set(keys).size === keys.length
    && keys.every((key, index) => index === 0 || keys[index - 1]! < key)
}

function isWritableRoot(value: unknown): value is CommandSandboxWritableRoot {
  return isRecord(value)
    && hasExactKeys(value, ['root', 'readOnlySubpaths'])
    && typeof value.root === 'string'
    && normalizeHostCanonicalAbsolutePath(value.root) === value.root
    && isCanonicalSortedPathArray(value.readOnlySubpaths)
}

function sameCanonicalPaths(left: readonly string[], right: readonly string[]): boolean {
  try {
    return canonicalJson(normalizeRoots(left)) === canonicalJson(normalizeRoots(right))
  } catch {
    return false
  }
}

function canonicalHbsWorkspacePrefixLength(
  entries: readonly Readonly<HbsFileSystemSandboxEntry>[],
): number | null {
  const required = [
    { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
    { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
  ]
  if (canonicalJson(entries.slice(0, required.length)) !== canonicalJson(required)) return null
  let index = required.length
  for (const kind of ['slash_tmp', 'tmpdir'] as const) {
    if (canonicalJson(entries[index]) === canonicalJson({
      path: { type: 'special', value: { kind } },
      access: 'write',
    })) index += 1
  }
  return index
}

function workspaceProjectionMatches(
  profile: Extract<HbsPermissionProfile, { type: 'managed' }>,
  windows: HbsWindowsResolvedSandboxPermissions,
  roots: readonly CommandSandboxWritableRoot[],
): boolean {
  if (profile.file_system.type !== 'restricted') return false
  const prefixLength = canonicalHbsWorkspacePrefixLength(profile.file_system.entries)
  if (prefixLength === null) return false
  const tail = profile.file_system.entries.slice(prefixLength)
  if (!isCanonicalHbsWorkspaceTail(tail)) return false
  const writePaths = windows.file_system.entries.flatMap((candidate) => (
    candidate.path.type === 'path' && candidate.access === 'write' ? [candidate.path.path] : []
  ))
  const expectedRoots = [...writePaths, ...windows.temporary_write_roots]
  if (!sameCanonicalPaths(roots.map((candidate) => candidate.root), expectedRoots)) return false
  const writeKeys = new Set(expectedRoots.map((candidate) => comparisonPath(candidate)))
  const expectedReadOnly = windows.file_system.entries.flatMap((candidate) => (
    candidate.path.type === 'path'
      && candidate.access === 'read'
      && !writeKeys.has(comparisonPath(candidate.path.path))
      ? [candidate.path.path]
      : []
  ))
  return sameCanonicalPaths(roots.flatMap((candidate) => candidate.readOnlySubpaths), expectedReadOnly)
}

function isCanonicalCommandSandboxPolicy(value: unknown): value is CommandSandboxPolicy {
  if (!isRecord(value) || !hasExactKeys(value, [
    'schemaVersion', 'source', 'profileKind', 'mode', 'permissionProfile', 'windows',
    'filesystem', 'network', 'policySha256',
  ])) return false
  if (
    value.schemaVersion !== 3
    || value.source !== 'codex_compatible_command_sandbox_policy'
    || (value.profileKind !== 'built-in' && value.profileKind !== 'permission-profile')
    || (value.mode !== 'read-only' && value.mode !== 'workspace-write' && value.mode !== 'danger-full-access')
    || typeof value.policySha256 !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(value.policySha256)
    || !isRecord(value.network)
    || !hasExactKeys(value.network, ['access'])
    || (value.network.access !== 'restricted' && value.network.access !== 'enabled')
    || !isRecord(value.filesystem)
    || !hasExactKeys(value.filesystem, [
      'authority', 'projection', 'readAccess', 'writeAccess', 'writableRoots',
    ])
    || value.filesystem.authority !== 'derived_preflight_only'
    || (
      value.filesystem.projection !== 'built_in_exact'
      && value.filesystem.projection !== 'permission_profile_fail_closed'
      && value.filesystem.projection !== 'permission_profile_full_access'
    )
    || (value.filesystem.readAccess !== 'full' && value.filesystem.readAccess !== 'profile')
    || (
      value.filesystem.writeAccess !== 'none'
      && value.filesystem.writeAccess !== 'roots'
      && value.filesystem.writeAccess !== 'full'
    )
    || !Array.isArray(value.filesystem.writableRoots)
    || !value.filesystem.writableRoots.every(isWritableRoot)
  ) return false
  const compiledProfile = compileHbsPermissionProfile(value.permissionProfile)
  if (compiledProfile.status !== 'compiled'
    || canonicalJson(compiledProfile.permissionProfile) !== canonicalJson(value.permissionProfile)) return false
  const profile = compiledProfile.permissionProfile

  const roots = value.filesystem.writableRoots as readonly CommandSandboxWritableRoot[]
  const rootKeys = roots.map((root) => comparisonPath(root.root))
  if (!rootKeys.every((key, index) => index === 0 || rootKeys[index - 1]! < key)) return false

  if (profile.type === 'disabled') {
    const expectedProjection = value.profileKind === 'built-in'
      ? 'built_in_exact'
      : 'permission_profile_full_access'
    return profile.type === 'disabled'
      && value.mode === 'danger-full-access'
      && value.windows === null
      && value.filesystem.authority === 'derived_preflight_only'
      && value.filesystem.projection === expectedProjection
      && value.filesystem.readAccess === 'full'
      && value.filesystem.writeAccess === 'full'
      && roots.length === 0
      && value.network.access === 'enabled'
  }
  if (!isCanonicalHbsWindowsResolvedSandboxPermissions(value.windows) || profile.type !== 'managed'
    || profile.file_system.type !== 'restricted') return false
  const resolved = resolveHbsPermissionProfileForWindows({
    permissionProfile: profile,
    workspaceRoots: value.windows.workspace_roots,
    temporaryWriteRoots: value.windows.temporary_write_roots,
  })
  if (resolved.status !== 'ready'
    || canonicalJson(resolved.permissions) !== canonicalJson(value.windows)
    || value.network.access !== profile.network) return false
  const expectedMode = hbsWindowsPermissionsHaveWritableRoots(value.windows)
    ? 'workspace-write'
    : 'read-only'
  if (value.mode !== expectedMode) return false
  if (value.profileKind === 'permission-profile') {
    return value.filesystem.authority === 'derived_preflight_only'
      && value.filesystem.projection === 'permission_profile_fail_closed'
      && value.filesystem.readAccess === 'profile'
      && value.filesystem.writeAccess === 'none'
      && roots.length === 0
  }
  if (
    profile.file_system.glob_scan_max_depth !== undefined
    || value.filesystem.authority !== 'derived_preflight_only'
    || value.filesystem.projection !== 'built_in_exact'
    || value.filesystem.readAccess !== 'full'
  ) return false
  if (value.mode === 'read-only') {
    return value.filesystem.writeAccess === 'none'
      && roots.length === 0
      && value.windows.workspace_roots.length === 0
      && value.windows.temporary_write_roots.length === 0
      && canonicalJson(profile.file_system.entries) === canonicalJson([
        { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
      ])
  }
  if (value.filesystem.writeAccess !== 'roots' || roots.length === 0
    || value.windows.workspace_roots.length === 0) return false
  return canonicalHbsWorkspacePrefixLength(profile.file_system.entries) !== null
    && workspaceProjectionMatches(profile, value.windows, roots)
}

function unavailable(
  reasonCode: Extract<CommandSandboxPolicyResolution, { status: 'unavailable' }>['reasonCode'],
  details: readonly string[],
): CommandSandboxPolicyResolution {
  return Object.freeze({ status: 'unavailable', reasonCode, details: Object.freeze([...details]), canFallbackToUnsandboxed: false })
}

export function createUnavailableRestrictedSandboxBackendCapability(
  unavailableReasons: readonly string[] = ['hbs_native_sandbox_backend_unavailable'],
): Readonly<CommandSandboxBackendCapability> {
  return Object.freeze({
    kind: 'codex-compatible-native',
    available: false,
    supportedModes: Object.freeze(['read-only', 'workspace-write'] as const),
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'not_enforced',
    unavailableReasons: Object.freeze([...unavailableReasons]),
  })
}

export function createHbsNativeWindowsSandboxBackendCapability(input: {
  readonly implementation?: HbsNativeWindowsSandboxImplementation
} = {}): Readonly<CommandSandboxBackendCapability> {
  return Object.freeze({
    kind: 'codex-compatible-native',
    available: true,
    supportedModes: Object.freeze(['read-only', 'workspace-write'] as const),
    filesystemEnforcement: 'enforced',
    networkEnforcement: input.implementation === 'unelevated'
      ? 'environment_restricted'
      : 'enforced',
    processTreeEnforcement: 'enforced',
    unavailableReasons: Object.freeze([]),
  })
}

export function createExplicitFullAccessBackendCapability(input: {
  readonly available: boolean
}): Readonly<CommandSandboxBackendCapability> {
  return Object.freeze({
    kind: 'explicit-host-full-access',
    available: input.available,
    supportedModes: Object.freeze(['danger-full-access'] as const),
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'not_enforced',
    unavailableReasons: Object.freeze(input.available ? [] : ['explicit_full_access_backend_unavailable']),
  })
}

/** Resolves a structurally recomputed PermissionProfile envelope against backend evidence. */
export function resolveCommandSandboxPolicy(input: {
  readonly policy: Readonly<CommandSandboxPolicy>
  readonly backend: Readonly<CommandSandboxBackendCapability>
}): CommandSandboxPolicyResolution {
  if (!isCanonicalCommandSandboxPolicy(input.policy)) {
    return unavailable('sandbox_policy_binding_invalid', ['permission_profile_policy_structure_invalid'])
  }
  try {
    if (input.policy.policySha256 !== computeCommandSandboxPolicySha256(input.policy)) {
      return unavailable('sandbox_policy_binding_invalid', ['policy_payload_hash_mismatch'])
    }
  } catch {
    return unavailable('sandbox_policy_binding_invalid', ['policy_payload_invalid'])
  }
  const mode = input.policy.mode
  if (!input.backend.available) return unavailable('sandbox_backend_unavailable', input.backend.unavailableReasons)
  if (!input.backend.supportedModes.includes(mode)) {
    return unavailable('sandbox_mode_not_supported', [`backend:${input.backend.kind}`, `mode:${mode}`])
  }
  const expectedKind = mode === 'danger-full-access' ? 'explicit-host-full-access' : 'codex-compatible-native'
  const linuxRestricted = mode !== 'danger-full-access' && process.platform === 'linux' && input.backend.kind === 'linux-bubblewrap'
  if (!linuxRestricted && input.backend.kind !== expectedKind) {
    return unavailable('sandbox_mode_not_supported', [`backend:${input.backend.kind}`, `expected_backend:${expectedKind}`])
  }
  if (mode !== 'danger-full-access' && (
    input.backend.filesystemEnforcement !== 'enforced'
    || input.backend.processTreeEnforcement !== 'enforced'
    || (
      input.policy.network.access === 'restricted'
      && input.backend.networkEnforcement !== 'enforced'
      && input.backend.networkEnforcement !== 'environment_restricted'
    )
  )) return unavailable('sandbox_backend_unavailable', [
    `filesystem:${input.backend.filesystemEnforcement}`,
    `network:${input.backend.networkEnforcement}`,
    `process_tree:${input.backend.processTreeEnforcement}`,
  ])
  return Object.freeze({
    status: 'ready',
    policy: input.policy,
    backend: input.backend,
    canFallbackToUnsandboxed: false,
  })
}
