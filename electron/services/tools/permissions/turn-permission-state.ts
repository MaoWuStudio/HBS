// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import path from 'node:path'
import { pathIsSameOrInside } from './turn-filesystem-rules'
import { projectPermissionApprovalSettings, type PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'

import { DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY, type HbsShellEnvironmentPolicy } from '@shared/commands/shellEnvironmentPolicy'
import type {
  RuntimeCommandExecutableIdentity,
  RuntimeCommandFilesystemIdentity,
} from '@shared/commands/runtimeCommandResolvedInvocation'
import {
  projectHbsGranularApprovalPolicy,
  type HbsGranularApprovalPolicy,
} from '@shared/permissions/granularApprovalPolicy'
import type {
  HbsApprovalReviewer,
  HbsPermissionProfileId,
} from '@shared/permissions/permissionProfiles'
import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  type HbsPermissionProfileKind,
} from '@shared/permissions/permissionProfiles'
import {
  comparisonPath,
  hbsWindowsPermissionsHaveWritableRoots,
  compileHbsPermissionProfile,
  normalizeHostCanonicalAbsolutePath,
  normalizeRootsPreservingOrder,
  PROTECTED_WORKSPACE_METADATA_NAMES,
  resolveHbsPermissionProfileForWindows,
  type HbsFileSystemSandboxEntry,
  type HbsPermissionProfile,
} from '../../sandbox/permission-profile'
import type {
  HbsNativeWindowsSandboxImplementation,
  CommandSandboxMode,
} from '../../sandbox/command-sandbox-policy'
import { resolveHbsWorkspaceMetadataReadOnlySubpaths } from '../../sandbox/command-sandbox-policy'
import { resolveRuntimeCommandTargetTemporaryEnvironment } from '../runtime-command/runtime-command-broker-environment'
import {
  captureRuntimeCommandFilesystemIdentity,
  revalidateRuntimeCommandFilesystemIdentity,
} from '../runtime-command/runtime-command-filesystem-identity'
import {
  resolveHbsApprovalReviewTurnBinding,
  revalidateHbsApprovalReviewTurnBinding,
  type ResolvedHbsApprovalReviewTurnBinding,
} from './approval-review-turn-binding'
import {
  isIssuedHbsEnvironmentPermissionSnapshot,
  issueHbsEnvironmentPermissionSnapshot,
  type HbsActivePermissionProfile,
  type HbsEnvironmentPermissionSnapshot,
} from './environment-permission-snapshot'
import {
  digestMainHbsWorkspaceBinding,
  isIssuedMainHbsWorkspaceBinding,
  mainHbsWorkspaceBindingRoots,
  type HbsMainWorkspaceBinding,
} from './main-workspace-binding'
import type { SessionPermissionProfileSelection } from './session-permission-profile-state'
import {
  isIssuedHbsSessionSecurityInstanceSnapshot,
  revalidateHbsSessionSecurityInstanceSnapshot,
  type HbsSessionSecurityInstanceSnapshot,
} from './session-security-instance'
import {
  isIssuedHbsTrustedPermissionProfileCatalogSnapshot,
  resolveHbsTrustedPermissionProfileForWorkspace,
  type HbsTrustedPermissionProfileCatalogSnapshot,
} from './trusted-permission-profile-catalog'

const turnPermissionStateBrand: unique symbol = Symbol('hbs-turn-permission-state')
const issuedTurnPermissionStates = new WeakSet<object>()
const issuedReviewerReadOnlyTurnPermissionStates = new WeakSet<object>()
const userInputRequestedTurnPermissionStates = new WeakSet<object>()
const turnSessionSecurityInstanceSnapshots = new WeakMap<
  object,
  Readonly<HbsSessionSecurityInstanceSnapshot>
>()
const turnTrustedCatalogSnapshots = new WeakMap<
  object,
  Readonly<HbsTrustedPermissionProfileCatalogSnapshot>
>()
const turnApprovalReviewBindings = new WeakMap<
  object,
  Readonly<ResolvedHbsApprovalReviewTurnBinding>
>()
const reviewerParentTurnPermissionStates = new WeakMap<
  object,
  Readonly<HbsTurnPermissionState>
>()

export interface HbsTurnWorkspaceIdentitySnapshot {
  readonly workspaceRoot: string
  readonly rootIdentity: Readonly<RuntimeCommandFilesystemIdentity>
  readonly protectedMetadata: readonly Readonly<{
    readonly name: typeof PROTECTED_WORKSPACE_METADATA_NAMES[number]
    readonly absolutePath: string
    readonly kind: 'directory' | 'file'
    readonly role: 'namespace' | 'gitdir_target'
    readonly access: 'read_only_carveout'
    readonly identity: Readonly<RuntimeCommandFilesystemIdentity>
  }>[]
}

export interface HbsTurnReadGrantIdentitySnapshot {
  readonly readRoot: string
  readonly kind: 'file' | 'directory'
  readonly identity: Readonly<RuntimeCommandFilesystemIdentity>
}

export interface HbsTurnTemporaryWriteRootIdentitySnapshot {
  readonly temporaryWriteRoot: string
  readonly identity: Readonly<RuntimeCommandFilesystemIdentity>
}

export interface HbsTurnPermissionState {
  readonly [turnPermissionStateBrand]: true
  readonly schemaVersion: 1
  readonly platform: 'win32' | 'linux' | 'darwin'
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: 'root-agent:main'
  readonly profileId: HbsPermissionProfileId
  readonly profileKind: HbsPermissionProfileKind
  readonly profileDigest: `sha256:${string}`
  readonly profileCompilerVersion: string
  readonly catalogDigest: `sha256:${string}`
  readonly sessionSecurityInstanceDigest: `sha256:${string}`
  readonly profileSelectionRevision: number
  readonly approvalPolicy: 'untrusted' | 'on-request' | 'never'
  readonly granularApprovalPolicy?: Readonly<HbsGranularApprovalPolicy>
  readonly reviewer: HbsApprovalReviewer
  readonly approvalSettings?: Readonly<PermissionApprovalSettings>
  readonly approvalReviewBindingDigest?: `sha256:${string}`
  readonly approvalAuthorizationContextDigest?: `sha256:${string}`
  readonly approvalReviewerOwnerDigest?: `sha256:${string}`
  /** Main-private parent Turn binding for a derived Reviewer read-only state. */
  readonly reviewerParentStateDigest?: `sha256:${string}`
  readonly grantPolicy: 'baseline-only' | 'baseline-and-on-request'
  /** Main-issued execution environment; its concrete profile is authoritative. */
  readonly environment: Readonly<HbsEnvironmentPermissionSnapshot>
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly workspaceBinding: Readonly<HbsMainWorkspaceBinding>
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly workspaceRoots: readonly string[]
  readonly workspaceIdentitySnapshots: readonly Readonly<HbsTurnWorkspaceIdentitySnapshot>[]
  readonly readGrantIdentitySnapshots: readonly Readonly<HbsTurnReadGrantIdentitySnapshot>[]
  readonly temporaryWriteRoots: readonly string[]
  readonly temporaryWriteRootIdentitySnapshots: readonly Readonly<
    HbsTurnTemporaryWriteRootIdentitySnapshot
  >[]
  readonly permissionProfile: Readonly<HbsPermissionProfile>
  readonly sandboxMode: CommandSandboxMode
  readonly sandboxImplementation: HbsNativeWindowsSandboxImplementation
  readonly sandboxPrivateDesktop: boolean
  readonly shellEnvironmentPolicy: Readonly<HbsShellEnvironmentPolicy>
  readonly stateDigest: `sha256:${string}`
}

export type HbsTurnPermissionStateResolution =
  | Readonly<{
      status: 'ready'
      state: Readonly<HbsTurnPermissionState>
    }>
  | Readonly<{
      status: 'unavailable'
      reasonCode:
        | 'hbs_permission_turn_identity_invalid'
        | 'hbs_permission_turn_session_mismatch'
        | 'hbs_permission_turn_session_instance_changed'
        | 'hbs_permission_turn_workspace_invalid'
        | 'hbs_permission_turn_workspace_identity_changed'
        | 'hbs_permission_turn_profile_snapshot_invalid'
        | 'hbs_permission_turn_reviewer_binding_invalid'
        | 'hbs_permission_turn_reviewer_parent_invalid'
        | 'hbs_permission_turn_environment_invalid'
        | 'hbs_permission_turn_read_root_invalid'
        | 'hbs_permission_turn_temporary_root_invalid'
        | 'hbs_permission_windows_required'
        | 'sandbox_permission_profile_catalog_invalid'
        | 'sandbox_permission_profile_invalid'
        | 'sandbox_policy_invalid_root'
        | 'windows_sandbox_protected_metadata_unavailable'
        | 'windows_sandbox_managed_profile_required'
      details: readonly string[]
    }>

function unavailable(
  reasonCode: Extract<HbsTurnPermissionStateResolution, { status: 'unavailable' }>['reasonCode'],
  details: readonly string[] = [],
): HbsTurnPermissionStateResolution {
  return Object.freeze({
    status: 'unavailable',
    reasonCode,
    details: Object.freeze([...details]),
  })
}

function normalizeIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= 512 && !normalized.includes('\0')
    ? normalized
    : undefined
}

export function hasWritableTmpdir(profile: Readonly<HbsPermissionProfile>): boolean {
  return profile.type === 'managed'
    && profile.file_system.type === 'restricted'
    && profile.file_system.entries.some((entry) => (
      entry.access === 'write'
      && entry.path.type === 'special'
      && entry.path.value.kind === 'tmpdir'
    ))
}

export function resolveSandboxMode(input: Readonly<{
  permissionProfile: Readonly<HbsPermissionProfile>
  workspaceRoots: readonly string[]
  temporaryWriteRoots: readonly string[]
}>): CommandSandboxMode | null {
  if (input.permissionProfile.type === 'disabled') return 'danger-full-access'
  if (
    input.permissionProfile.type !== 'managed'
    || input.permissionProfile.file_system.type !== 'restricted'
  ) return null
  const resolution = resolveHbsPermissionProfileForWindows({
    permissionProfile: input.permissionProfile,
    workspaceRoots: input.workspaceRoots,
    temporaryWriteRoots: input.temporaryWriteRoots,
  })
  if (resolution.status !== 'ready') return null
  return hbsWindowsPermissionsHaveWritableRoots(resolution.permissions)
    ? 'workspace-write'
    : 'read-only'
}

function digestState(
  value: Omit<HbsTurnPermissionState, typeof turnPermissionStateBrand | 'stateDigest'>,
): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')}`
}

function reviewerReadOnlyPermissionProfile(
  readOnlyProfile: Readonly<HbsPermissionProfile>,
  parentProfile: Readonly<HbsPermissionProfile>,
): Readonly<HbsPermissionProfile> | null {
  if (readOnlyProfile.type !== 'managed' || readOnlyProfile.file_system.type !== 'restricted') return null
  // Full access contributes no deny entries. The reviewer still receives only the
  // trusted read-only filesystem profile and restricted network.
  if (parentProfile.type === 'disabled') return Object.freeze({ ...readOnlyProfile, network:'restricted' as const })
  if (parentProfile.type !== 'managed' || parentProfile.file_system.type !== 'restricted') return null
  const inheritedDenials = parentProfile.file_system.entries.filter((entry) => (
    entry.access === 'deny'
  ))
  const compiled = compileHbsPermissionProfile(Object.freeze({
    type: 'managed' as const,
    file_system: Object.freeze({
      type: 'restricted' as const,
      entries: Object.freeze([
        ...readOnlyProfile.file_system.entries,
        ...inheritedDenials,
      ]),
      ...(parentProfile.file_system.glob_scan_max_depth === undefined
        ? {}
        : { glob_scan_max_depth: parentProfile.file_system.glob_scan_max_depth }),
    }),
    // Reviewer investigation never inherits a parent's broader network grant.
    network: 'restricted' as const,
  }))
  return compiled.status === 'compiled' ? compiled.permissionProfile : null
}

function denyEntryMatchesPath(
  entry: Readonly<HbsFileSystemSandboxEntry>,
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  if (entry.access !== 'deny') return false
  if (entry.path.type === 'path') return pathIsSameOrInside(entry.path.path, candidate, platform)
  if (entry.path.type === 'glob_pattern') {
    try {
      const api = platform === 'win32' ? path.win32 : path.posix
      return api.matchesGlob(
        comparisonPath(candidate, platform),
        comparisonPath(entry.path.pattern, platform),
      )
    } catch {
      // The Native policy rejects an invalid deny glob. Main must fail closed too.
      return true
    }
  }
  // On Windows :root is the only remaining special that maps to the whole
  // volume. project_roots have already been materialized to exact paths;
  // tmpdir/slash_tmp/unknown have no deny ACL projection in the Native policy.
  return entry.path.value.kind === 'root'
}

function sameHostPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return comparisonPath(left, platform) === comparisonPath(right, platform)
}

function fileIdentityFitsNativePolicyRootAuthority(
  identity: Readonly<RuntimeCommandFilesystemIdentity>,
): identity is Readonly<RuntimeCommandExecutableIdentity> {
  const candidate = identity as Partial<RuntimeCommandExecutableIdentity>
  return typeof candidate.sha256 === 'string'
    && Number.isSafeInteger(candidate.byteLength)
    && candidate.byteLength! >= 0
}

function hostPathIsSameOrInside(
  root: string,
  candidate: string,
  platform: NodeJS.Platform,
): boolean | null {
  const normalizedRoot = normalizeHostCanonicalAbsolutePath(root, platform)
  const normalizedCandidate = normalizeHostCanonicalAbsolutePath(candidate, platform)
  if (!normalizedRoot || !normalizedCandidate) return null
  return pathIsSameOrInside(normalizedRoot, normalizedCandidate, platform)
}

interface HbsConcreteReadGrantRoot {
  readonly readRoot: string
  readonly missingPathBehavior?: 'skip'
}

function resolveConcreteReadGrantRoots(input: Readonly<{
  permissionProfile: Readonly<HbsPermissionProfile>
  workspaceRoots: readonly string[]
  platform: NodeJS.Platform
}>): readonly Readonly<HbsConcreteReadGrantRoot>[] | null {
  if (input.permissionProfile.type !== 'managed') return Object.freeze([])
  if (input.permissionProfile.file_system.type !== 'restricted') return null
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix
  const roots: HbsConcreteReadGrantRoot[] = []
  const add = (candidate: string, missingPathBehavior?: 'skip') => {
    const normalized = normalizeHostCanonicalAbsolutePath(candidate)
    if (!normalized) return false
    const existingIndex = roots.findIndex((root) => (
      sameHostPath(root.readRoot, normalized, input.platform)
    ))
    if (existingIndex < 0) {
      roots.push(Object.freeze({
        readRoot: normalized,
        ...(missingPathBehavior === undefined ? {} : { missingPathBehavior }),
      }))
    } else if (missingPathBehavior === undefined) {
      // A mandatory occurrence of the same path wins over a skip-missing
      // occurrence. Otherwise entry ordering could accidentally weaken the
      // resolved profile's admission semantics.
      roots[existingIndex] = Object.freeze({ readRoot: normalized })
    }
    return true
  }
  for (const configuredEntry of input.permissionProfile.file_system.entries) {
    if (configuredEntry.access !== 'read') continue
    if (configuredEntry.path.type === 'path') {
      if (!add(configuredEntry.path.path, configuredEntry.missing_path_behavior)) return null
      continue
    }
    if (configuredEntry.path.type === 'glob_pattern') return null
    const special = configuredEntry.path.value
    // Root/minimal/tmp/unknown special paths are resolved by the native
    // PermissionProfile runtime. They are not concrete workspace read grants
    // and therefore do not require an HBS workspace identity snapshot.
    if (special.kind !== 'project_roots') continue
    for (const workspaceRoot of input.workspaceRoots) {
      const readRoot = special.subpath
        ? pathApi.resolve(workspaceRoot, special.subpath)
        : workspaceRoot
      if (
        hostPathIsSameOrInside(workspaceRoot, readRoot, input.platform) !== true
        || !add(readRoot, configuredEntry.missing_path_behavior)
      ) return null
    }
  }
  return Object.freeze(roots)
}

function captureReadGrantIdentitySnapshots(input: Readonly<{
  readRoots: readonly Readonly<HbsConcreteReadGrantRoot>[]
  platform: NodeJS.Platform
}>): Readonly<{
  status: 'ready'
  snapshots: readonly Readonly<HbsTurnReadGrantIdentitySnapshot>[]
}> | Readonly<{
  status: 'unavailable'
  reason: 'identity-unavailable'
}> {
  const snapshots: HbsTurnReadGrantIdentitySnapshot[] = []
  for (const readGrant of input.readRoots) {
    const readRoot = readGrant.readRoot
    const directoryIdentity = captureRuntimeCommandFilesystemIdentity({
      absolutePath: readRoot,
      kind: 'directory',
      platform: input.platform,
    })
    const kind = directoryIdentity ? 'directory' as const : 'file' as const
    const identity = directoryIdentity ?? captureRuntimeCommandFilesystemIdentity({
      absolutePath: readRoot,
      kind: 'file',
      platform: input.platform,
    })
    if (!identity) {
      if (readGrant.missingPathBehavior === 'skip') continue
      return Object.freeze({ status: 'unavailable', reason: 'identity-unavailable' })
    }
    snapshots.push(Object.freeze({
      readRoot,
      kind,
      identity: Object.freeze({ ...identity }),
    }))
  }
  return Object.freeze({
    status: 'ready',
    snapshots: Object.freeze(snapshots),
  })
}

function captureTemporaryWriteRootIdentitySnapshots(input: Readonly<{
  temporaryWriteRoots: readonly string[]
  platform: NodeJS.Platform
}>): readonly Readonly<HbsTurnTemporaryWriteRootIdentitySnapshot>[] | null {
  const snapshots: HbsTurnTemporaryWriteRootIdentitySnapshot[] = []
  for (const temporaryWriteRoot of input.temporaryWriteRoots) {
    const identity = captureRuntimeCommandFilesystemIdentity({
      absolutePath: temporaryWriteRoot,
      kind: 'directory',
      platform: input.platform,
    })
    if (!identity) return null
    snapshots.push(Object.freeze({
      temporaryWriteRoot,
      identity: Object.freeze({ ...identity }),
    }))
  }
  return Object.freeze(snapshots)
}

function captureWorkspaceIdentitySnapshots(input: Readonly<{
  workspaceBinding: Readonly<HbsMainWorkspaceBinding>
  workspaceRoots: readonly string[]
  protectedMetadataRules: readonly Readonly<{
    workspaceRoot: string
    name: typeof PROTECTED_WORKSPACE_METADATA_NAMES[number]
  }>[]
  permissionProfile: Readonly<HbsPermissionProfile>
  temporaryWriteRoots: readonly string[]
  platform: NodeJS.Platform
}>): Readonly<{
  snapshots: readonly Readonly<HbsTurnWorkspaceIdentitySnapshot>[]
  runtimeReadOnlyCarveouts: readonly string[]
}> | null {
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix
  const snapshots: HbsTurnWorkspaceIdentitySnapshot[] = []
  const runtimeReadOnlyCarveouts: string[] = []
  const exactAccess = new Map<string, 'read' | 'write' | 'deny'>()
  if (input.protectedMetadataRules.length > 0) {
    const windowsResolution = resolveHbsPermissionProfileForWindows({
      permissionProfile: input.permissionProfile,
      workspaceRoots: input.workspaceRoots,
      temporaryWriteRoots: input.temporaryWriteRoots,
    })
    if (windowsResolution.status !== 'ready') return null
    for (const configuredEntry of windowsResolution.permissions.file_system.entries) {
      if (configuredEntry.path.type !== 'path') continue
      const key = input.platform === 'win32'
        ? path.win32.normalize(configuredEntry.path.path).toLowerCase()
        : path.posix.normalize(configuredEntry.path.path)
      exactAccess.set(key, configuredEntry.access)
    }
  }
  const accessFor = (candidate: string) => exactAccess.get(
    input.platform === 'win32'
      ? path.win32.normalize(candidate).toLowerCase()
      : path.posix.normalize(candidate),
  )
  for (const workspaceRoot of input.workspaceRoots) {
    const boundRoot = mainHbsWorkspaceBindingRoots(input.workspaceBinding).find((candidate) => (
      sameHostPath(workspaceRoot, candidate.canonicalPath, input.platform)
    ))
    const rootIdentity = captureRuntimeCommandFilesystemIdentity({
      absolutePath: workspaceRoot,
      kind: 'directory',
      platform: input.platform,
    })
    if (!rootIdentity) {
      // Codex's Windows materializer ignores a configured root that does not
      // currently exist; it does not make the whole workspace unavailable.
      // The bound primary workspace is different: it must remain present and
      // identity-stable because it owns this Turn.
      if (boundRoot) return null
      continue
    }
    const protectedMetadata: Array<HbsTurnWorkspaceIdentitySnapshot['protectedMetadata'][number]> = []
    const protectedNames = new Set(input.protectedMetadataRules
      .filter((rule) => sameHostPath(rule.workspaceRoot, workspaceRoot, input.platform))
      .map((rule) => rule.name))
    if (protectedNames.size > 0) {
      const namespacePaths = new Map(
        PROTECTED_WORKSPACE_METADATA_NAMES.map((name) => [
          input.platform === 'win32'
            ? path.win32.normalize(pathApi.join(workspaceRoot, name)).toLowerCase()
            : path.posix.normalize(pathApi.join(workspaceRoot, name)),
          name,
        ]),
      )
      for (const absolutePath of resolveHbsWorkspaceMetadataReadOnlySubpaths(workspaceRoot)) {
        const namespaceName = namespacePaths.get(
          input.platform === 'win32'
            ? path.win32.normalize(absolutePath).toLowerCase()
            : path.posix.normalize(absolutePath),
        )
        // A gitdir target belongs to the `.git` namespace. Other namespaces
        // are exact children of the workspace root.
        const name = namespaceName ?? '.git'
        if (!protectedNames.has(name)) continue
        const configuredAccess = accessFor(absolutePath)
        // Codex defaults are suppressed by an explicit rule for the same path.
        if (configuredAccess === 'write' || configuredAccess === 'deny') continue
        // Keep logical path protection independent from the optional identity
        // evidence. Codex does not reject a workspace merely because an
        // existing metadata path cannot be pinned by this extra HBS evidence
        // layer, but the sandbox path rule must still remain read-only.
        if (configuredAccess === undefined) runtimeReadOnlyCarveouts.push(absolutePath)
        const directoryIdentity = captureRuntimeCommandFilesystemIdentity({
          absolutePath,
          kind: 'directory',
          platform: input.platform,
        })
        const kind = directoryIdentity ? 'directory' as const : 'file' as const
        const identity = directoryIdentity ?? captureRuntimeCommandFilesystemIdentity({
          absolutePath,
          kind: 'file',
          platform: input.platform,
        })
        // Codex's skip-missing/default metadata logic has no admission side
        // effect. An object that cannot be captured is left to the sandbox's
        // normal path policy instead of making the whole Turn unavailable.
        if (!identity) continue
        // Content identity is streamed and the outer broker frame carries only
        // its fixed-size digest and byte length, so file size itself is not an
        // admission rule.
        if (kind === 'file' && !fileIdentityFitsNativePolicyRootAuthority(identity)) continue
        protectedMetadata.push(Object.freeze({
          name,
          absolutePath,
          kind,
          role: namespaceName ? 'namespace' : 'gitdir_target',
          access: 'read_only_carveout',
          identity: Object.freeze({ ...identity }),
        }))
      }
    }
    snapshots.push(Object.freeze({
      workspaceRoot,
      rootIdentity: Object.freeze({ ...rootIdentity }),
      protectedMetadata: Object.freeze(protectedMetadata),
    }))
  }
  return Object.freeze({
    snapshots: Object.freeze(snapshots),
    runtimeReadOnlyCarveouts: normalizeRootsPreservingOrder(runtimeReadOnlyCarveouts),
  })
}

export function addRuntimeSecurityCarveouts(
  permissionProfile: Readonly<HbsPermissionProfile>,
  input: Readonly<{
    readOnlyPaths: readonly string[]
  }>,
): Readonly<HbsPermissionProfile> | null {
  if (input.readOnlyPaths.length === 0) return permissionProfile
  if (permissionProfile.type !== 'managed' || permissionProfile.file_system.type !== 'restricted') {
    return null
  }
  const exactAccess = new Map<string, 'read' | 'write' | 'deny'>()
  for (const entry of permissionProfile.file_system.entries) {
    if (entry.path.type === 'path') exactAccess.set(entry.path.path.toLowerCase(), entry.access)
  }
  if (input.readOnlyPaths.some((candidate) => {
    const access = exactAccess.get(candidate.toLowerCase())
    return access !== undefined && access !== 'read'
  })) return null
  const entries = [
    ...permissionProfile.file_system.entries,
    ...input.readOnlyPaths
      .filter((candidate) => exactAccess.get(candidate.toLowerCase()) !== 'read')
      .map((candidate) => Object.freeze({
        path: Object.freeze({ type: 'path' as const, path: candidate }),
        access: 'read' as const,
        missing_path_behavior: 'skip' as const,
      })),
  ]
  const compiled = compileHbsPermissionProfile(Object.freeze({
    type: 'managed' as const,
    file_system: Object.freeze({
      type: 'restricted' as const,
      entries: Object.freeze(entries),
      ...(permissionProfile.file_system.glob_scan_max_depth === undefined
        ? {}
        : { glob_scan_max_depth: permissionProfile.file_system.glob_scan_max_depth }),
    }),
    network: permissionProfile.network,
  }))
  return compiled.status === 'compiled' ? compiled.permissionProfile : null
}

function resolveOrdinaryWritableRoots(input: Readonly<{
  permissionProfile: Readonly<HbsPermissionProfile>
  workspaceRoots: readonly string[]
  platform: NodeJS.Platform
}>): Readonly<{
  roots: readonly string[]
  protectedMetadataRules: readonly Readonly<{
    workspaceRoot: string
    name: typeof PROTECTED_WORKSPACE_METADATA_NAMES[number]
  }>[]
}> | undefined {
  if (input.permissionProfile.type !== 'managed') {
    return Object.freeze({
      roots: Object.freeze([]),
      protectedMetadataRules: Object.freeze([]),
    })
  }
  if (input.permissionProfile.file_system.type !== 'restricted') return undefined
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix
  const roots: string[] = []
  const add = (candidate: string) => {
    const normalized = normalizeHostCanonicalAbsolutePath(candidate)
    if (!normalized) return false
    if (!roots.some((root) => sameHostPath(root, normalized, input.platform))) roots.push(normalized)
    return true
  }
  for (const configuredEntry of input.permissionProfile.file_system.entries) {
    if (configuredEntry.access !== 'write') continue
    if (configuredEntry.path.type === 'path') {
      if (!add(configuredEntry.path.path)) return undefined
      continue
    }
    if (configuredEntry.path.type === 'glob_pattern') return undefined
    const special = configuredEntry.path.value
    // Root/minimal/tmp/unknown special paths stay in the native profile. Only
    // :workspace_roots needs Main to bind concrete runtime roots here.
    if (special.kind !== 'project_roots') continue
    for (const workspaceRoot of input.workspaceRoots) {
      if (!add(special.subpath
        ? pathApi.resolve(workspaceRoot, special.subpath)
        : workspaceRoot)) {
        return undefined
      }
    }
  }
  const protectedMetadataRules: Array<Readonly<{
    workspaceRoot: string
    name: typeof PROTECTED_WORKSPACE_METADATA_NAMES[number]
  }>> = []
  for (const configuredEntry of input.permissionProfile.file_system.entries) {
    if (configuredEntry.access !== 'read'
      || configuredEntry.missing_path_behavior !== 'skip'
      || configuredEntry.path.type !== 'special'
      || configuredEntry.path.value.kind !== 'project_roots') continue
    const subpath = configuredEntry.path.value.subpath
    if (!subpath) continue
    const normalizedName = pathApi.normalize(subpath).toLowerCase()
    const name = PROTECTED_WORKSPACE_METADATA_NAMES.find((candidate) => (
      normalizedName === candidate
    ))
    if (!name) continue
    for (const workspaceRoot of input.workspaceRoots) {
      protectedMetadataRules.push(Object.freeze({ workspaceRoot, name }))
    }
  }
  return Object.freeze({
    roots: Object.freeze(roots),
    // Fixed Codex custom-profile inheritance intentionally drops the built-in
    // workspace metadata skip entries. Never recreate them merely because a
    // resulting custom profile contains a broad writable root.
    protectedMetadataRules: Object.freeze(protectedMetadataRules),
  })
}

type CreateHbsTurnPermissionStateInput = Readonly<{
  sessionId: unknown
  turnId: unknown
  workspaceBinding: unknown
  selection: Readonly<SessionPermissionProfileSelection>
  sessionSecurityInstance: unknown
  catalogSnapshot: unknown
  platform?: NodeJS.Platform
  sourceEnvironment?: NodeJS.ProcessEnv
  sandboxImplementation?: HbsNativeWindowsSandboxImplementation
  sandboxPrivateDesktop?: boolean
  allowLoginShell?: boolean
  shellEnvironmentPolicy?: Readonly<HbsShellEnvironmentPolicy>
  approvalReviewBinding?: unknown
  environmentSelection?: unknown
  networkProxyFeatureEnabled?: boolean
  credentialBroker?: unknown
  approvalSettings?: Readonly<PermissionApprovalSettings>
}>

export type HbsTurnPermissionPromptDescriptor = Pick<
  HbsTurnPermissionState,
  | 'approvalPolicy'
  | 'granularApprovalPolicy'
  | 'reviewer'
  | 'sandboxMode'
  | 'permissionProfile'
  | 'workspaceRoots'
  | 'temporaryWriteRoots'
  | 'environment'
>

function createHbsTurnPermissionStateInternal(
  input: CreateHbsTurnPermissionStateInput,
  principal: Readonly<{
    reviewerReadOnly: boolean
    reviewerParentPermissionState?: Readonly<HbsTurnPermissionState>
    promptDescriptorOnly?: boolean
  }>,
): HbsTurnPermissionStateResolution | Readonly<{ status: 'descriptor'; descriptor: Readonly<HbsTurnPermissionPromptDescriptor> }> {
  const sessionId = normalizeIdentity(input.sessionId)
  const turnId = normalizeIdentity(input.turnId)
  if (!sessionId || !turnId) {
    return unavailable('hbs_permission_turn_identity_invalid')
  }
  if (input.selection.sessionId !== sessionId) {
    return unavailable('hbs_permission_turn_session_mismatch')
  }
  const approvalReviewer = input.selection.approvalReviewer ?? 'user'
  const approvalPolicy = input.selection.approvalPolicy
    ?? (input.selection.profileId === ':danger-full-access' ? 'never' : 'on-request')
  const granularApprovalPolicy = input.selection.granularApprovalPolicy === undefined
    ? undefined
    : projectHbsGranularApprovalPolicy(input.selection.granularApprovalPolicy)
  if (
    (approvalReviewer !== 'user'
      && approvalReviewer !== 'reviewer')
    || (approvalPolicy !== 'untrusted'
      && approvalPolicy !== 'on-request'
      && approvalPolicy !== 'never')
    || (input.selection.granularApprovalPolicy !== undefined && !granularApprovalPolicy)
    || (granularApprovalPolicy && approvalPolicy !== 'on-request')
  ) return unavailable('hbs_permission_turn_profile_snapshot_invalid')
  const approvalReviewBinding = input.approvalReviewBinding !== undefined
    ? resolveHbsApprovalReviewTurnBinding(input.approvalReviewBinding, {
        sessionId,
        turnId,
      })
    : null
  if (approvalReviewer === 'reviewer' && !approvalReviewBinding && !principal.promptDescriptorOnly) {
    return unavailable('hbs_permission_turn_reviewer_binding_invalid')
  }
  if (input.approvalReviewBinding !== undefined && !approvalReviewBinding) {
    return unavailable('hbs_permission_turn_reviewer_binding_invalid')
  }
  if (
    !isIssuedHbsSessionSecurityInstanceSnapshot(input.sessionSecurityInstance)
    || input.sessionSecurityInstance.sessionId !== sessionId
    || !revalidateHbsSessionSecurityInstanceSnapshot(
      input.sessionSecurityInstance,
      sessionId,
    )
  ) {
    return unavailable('hbs_permission_turn_session_instance_changed')
  }
  const platform = input.platform ?? process.platform
  if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin') {
    return unavailable('hbs_permission_windows_required')
  }
  if (
    !isIssuedMainHbsWorkspaceBinding(input.workspaceBinding)
    || input.workspaceBinding.sessionId !== sessionId
  ) {
    return unavailable('hbs_permission_turn_workspace_invalid')
  }
  const workspaceRoot = normalizeHostCanonicalAbsolutePath(input.workspaceBinding.canonicalPath)
  if (!workspaceRoot) return unavailable('hbs_permission_turn_workspace_invalid')
  const reviewerParentPermissionState = principal.reviewerReadOnly
    && isIssuedHbsTurnPermissionState(principal.reviewerParentPermissionState)
    ? principal.reviewerParentPermissionState
    : undefined
  const boundWorkspaceRoots = reviewerParentPermissionState
    ? reviewerParentPermissionState.workspaceRoots
    : input.workspaceBinding.roots.map((root) => root.canonicalPath)
  const catalogSnapshot = input.catalogSnapshot
  if (!isIssuedHbsTrustedPermissionProfileCatalogSnapshot(catalogSnapshot)) {
    return unavailable('hbs_permission_turn_profile_snapshot_invalid')
  }
  const profileResolution = resolveHbsTrustedPermissionProfileForWorkspace(catalogSnapshot, {
    profileId: input.selection.profileId,
    policyCwd: workspaceRoot,
    workspaceRoots: boundWorkspaceRoots,
    selectionSource: input.selection.profileSelectionSource
      ?? (input.selection.source === 'default' ? 'implicit-default' : 'explicit'),
  })
  if (profileResolution.status !== 'ready') {
    return unavailable(
      profileResolution.reasonCode === 'sandbox_permission_profile_catalog_invalid'
        || profileResolution.reasonCode === 'sandbox_permission_profile_invalid'
        || profileResolution.reasonCode === 'sandbox_policy_invalid_root'
        ? profileResolution.reasonCode
        : 'hbs_permission_turn_profile_snapshot_invalid',
      profileResolution.details,
    )
  }
  const resolvedProfile = profileResolution.profile
  if (principal.reviewerReadOnly && (
    !reviewerParentPermissionState
    || !isIssuedHbsTurnPermissionState(reviewerParentPermissionState)
    || reviewerParentPermissionState.sessionId !== sessionId
    || !revalidateHbsTurnPermissionStateFilesystem(reviewerParentPermissionState)
  )) return unavailable('hbs_permission_turn_reviewer_parent_invalid')
  const baseThreadPermissionProfile = reviewerParentPermissionState
    ? reviewerReadOnlyPermissionProfile(
        resolvedProfile.permissionProfile,
        reviewerParentPermissionState.permissionProfile,
      )
    : resolvedProfile.permissionProfile
  if (!baseThreadPermissionProfile) {
    return unavailable('hbs_permission_turn_reviewer_parent_invalid')
  }
  const threadPermissionProfile = baseThreadPermissionProfile
  const workspaceBindingDigest = digestMainHbsWorkspaceBinding(input.workspaceBinding)
  if (
    (input.selection.profileKind !== undefined
      && input.selection.profileKind !== resolvedProfile.profileKind)
    || (input.selection.profileDigest !== undefined
      && input.selection.profileDigest !== resolvedProfile.profileDigest)
    || (input.selection.compilerVersion !== undefined
      && input.selection.compilerVersion !== resolvedProfile.compilerVersion)
    || (resolvedProfile.profileKind === 'custom'
      && (!workspaceBindingDigest
        || input.selection.workspaceBindingDigest !== workspaceBindingDigest))
  ) {
    return unavailable('hbs_permission_turn_profile_snapshot_invalid')
  }
  let threadWorkspaceRoots: readonly string[]
  let workspaceRoots: readonly string[]
  let temporaryWriteRoots: readonly string[]
  try {
    threadWorkspaceRoots = normalizeRootsPreservingOrder(resolvedProfile.workspaceRoots)
  } catch {
    return unavailable('sandbox_policy_invalid_root', ['turn_permission_roots_invalid'])
  }
  const activeExtends = resolvedProfile.inheritanceClosure.length > 1
    ? resolvedProfile.inheritanceClosure.at(-2) as HbsPermissionProfileId
    : undefined
  const activePermissionProfile: Readonly<HbsActivePermissionProfile> = Object.freeze({
    id: resolvedProfile.profileId as HbsPermissionProfileId,
    ...(activeExtends ? { extends: activeExtends } : {}),
  })
  const configuredNetworkProxyConfig = resolvedProfile.configuredNetworkProxyConfig
  const environmentResolution = issueHbsEnvironmentPermissionSnapshot({
    platform,
    selection: input.environmentSelection,
    threadConfig: Object.freeze({
      cwd: workspaceRoot,
      workspaceRoots: threadWorkspaceRoots,
      permissionProfile: threadPermissionProfile,
      activePermissionProfile,
      profileWorkspaceRoots: resolvedProfile.additionalWorkspaceRoots,
      allowLoginShell: (input.allowLoginShell ?? true),
      selectedCapabilityRoots: Object.freeze([]),
      configuredNetworkProxyConfig,
      // The owner Environment may override the thread profile. Apply retirement
      // only after its effective profile is selected by the snapshot boundary.
      networkProxyFeatureEnabled: input.networkProxyFeatureEnabled ?? false,
      ...(input.credentialBroker === undefined
        ? {}
        : { credentialBroker: input.credentialBroker }),
    }),
  })
  if (environmentResolution.status !== 'ready') {
    return unavailable(
      'hbs_permission_turn_environment_invalid',
      [environmentResolution.reasonCode, ...environmentResolution.details],
    )
  }
  const environment = environmentResolution.snapshot
  const selectedPermissionProfile = environment.config.permissionProfile.permissionProfile
  try {
    workspaceRoots = normalizeRootsPreservingOrder(environment.workspaceRoots)
    temporaryWriteRoots = hasWritableTmpdir(selectedPermissionProfile)
      ? resolveRuntimeCommandTargetTemporaryEnvironment(
          input.sourceEnvironment ?? process.env,
          platform,
        ).roots
      : Object.freeze([])
  } catch {
    return unavailable('sandbox_policy_invalid_root', ['turn_permission_roots_invalid'])
  }
  const temporaryWriteRootIdentities = captureTemporaryWriteRootIdentitySnapshots({
    temporaryWriteRoots,
    platform,
  }) ?? Object.freeze([])
  const sandboxMode = resolveSandboxMode({
    permissionProfile: selectedPermissionProfile,
    workspaceRoots,
    temporaryWriteRoots,
  })
  if (!sandboxMode) {
    return unavailable('windows_sandbox_managed_profile_required')
  }
  const fullAccessTurn = isHbsFullAccessTurn({ sandboxMode, profileId: input.selection.profileId, approvalPolicy })
  const effectiveApprovalSettings = fullAccessTurn
    ? undefined
    : input.approvalSettings
  const approvalSettings = effectiveApprovalSettings === undefined ? undefined : projectPermissionApprovalSettings(effectiveApprovalSettings, sandboxMode === 'danger-full-access')
  if (effectiveApprovalSettings !== undefined && !approvalSettings) return unavailable('hbs_permission_turn_profile_snapshot_invalid')
  const ordinaryWritableRoots = resolveOrdinaryWritableRoots({
    permissionProfile: selectedPermissionProfile,
    workspaceRoots,
    platform,
  })
  if (!ordinaryWritableRoots) {
    return unavailable('windows_sandbox_managed_profile_required')
  }
  const identityRoots = normalizeRootsPreservingOrder([
    ...workspaceRoots,
    ...ordinaryWritableRoots.roots,
  ])
  const workspaceIdentities = captureWorkspaceIdentitySnapshots({
    workspaceBinding: input.workspaceBinding,
    workspaceRoots: identityRoots,
    protectedMetadataRules: sandboxMode === 'workspace-write'
      ? ordinaryWritableRoots.protectedMetadataRules
      : Object.freeze([]),
    permissionProfile: selectedPermissionProfile,
    temporaryWriteRoots,
    platform,
  })
  if (!workspaceIdentities) {
    return unavailable('windows_sandbox_protected_metadata_unavailable')
  }
  const runtimePermissionProfile = addRuntimeSecurityCarveouts(
    selectedPermissionProfile,
    {
      readOnlyPaths: workspaceIdentities.runtimeReadOnlyCarveouts,
    },
  )
  if (!runtimePermissionProfile) {
    return unavailable('windows_sandbox_protected_metadata_unavailable')
  }
  const concreteReadGrantRoots = resolveConcreteReadGrantRoots({
    permissionProfile: runtimePermissionProfile,
    workspaceRoots,
    platform,
  })
  const readGrantIdentities = concreteReadGrantRoots
    ? captureReadGrantIdentitySnapshots({
        readRoots: concreteReadGrantRoots,
        platform,
      })
    : Object.freeze({ status: 'unavailable' as const, reason: 'identity-unavailable' as const })
  const semantic = Object.freeze({
    schemaVersion: 1 as const,
    platform,
    sessionId,
    turnId,
    principalKind: 'root-agent' as const,
    principalId: 'root-agent:main' as const,
    profileId: input.selection.profileId,
    profileKind: resolvedProfile.profileKind,
    profileDigest: resolvedProfile.profileDigest,
    profileCompilerVersion: resolvedProfile.compilerVersion,
    catalogDigest: resolvedProfile.catalogDigest,
    sessionSecurityInstanceDigest: input.sessionSecurityInstance.instanceDigest,
    profileSelectionRevision: input.selection.revision,
    approvalPolicy: principal.reviewerReadOnly
      ? 'never' as const
      : approvalPolicy,
    ...(!principal.reviewerReadOnly && granularApprovalPolicy
      ? { granularApprovalPolicy }
      : {}),
    reviewer: approvalReviewer,
    ...(!principal.reviewerReadOnly && approvalSettings ? { approvalSettings } : {}),
    ...(approvalReviewBinding
      ? {
          approvalReviewBindingDigest: approvalReviewBinding.digest,
          approvalAuthorizationContextDigest: approvalReviewBinding.authorizationContext.digest,
          approvalReviewerOwnerDigest: approvalReviewBinding.reviewerOwner.digest,
        }
      : {}),
    ...(reviewerParentPermissionState
      ? { reviewerParentStateDigest: reviewerParentPermissionState.stateDigest }
      : {}),
    grantPolicy: principal.reviewerReadOnly || approvalPolicy === 'never'
      ? 'baseline-only' as const
      : 'baseline-and-on-request' as const,
    environment,
    environmentId: environment.environmentId,
    environmentProfileDigest: environment.environmentProfileDigest,
    workspaceBinding: input.workspaceBinding,
    workspaceId: input.workspaceBinding.workspaceId,
    workspaceRoot,
    workspaceRoots: Object.freeze([...workspaceRoots]),
    workspaceIdentitySnapshots: workspaceIdentities.snapshots,
    readGrantIdentitySnapshots: readGrantIdentities.status === 'ready'
      ? readGrantIdentities.snapshots
      : Object.freeze([]),
    temporaryWriteRoots: Object.freeze([...temporaryWriteRoots]),
    temporaryWriteRootIdentitySnapshots: temporaryWriteRootIdentities,
    permissionProfile: runtimePermissionProfile,
    sandboxMode,
    sandboxImplementation: (input.sandboxImplementation ?? 'unelevated'),
    sandboxPrivateDesktop: (input.sandboxPrivateDesktop ?? true),
    shellEnvironmentPolicy: (input.shellEnvironmentPolicy ?? DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY),
  })
  if (principal.promptDescriptorOnly) {
    return Object.freeze({
      status: 'descriptor' as const,
      descriptor: Object.freeze({
        approvalPolicy: semantic.approvalPolicy,
        ...(semantic.granularApprovalPolicy ? { granularApprovalPolicy: semantic.granularApprovalPolicy } : {}),
        reviewer: semantic.reviewer,
        sandboxMode: semantic.sandboxMode,
        permissionProfile: semantic.permissionProfile,
        workspaceRoots: semantic.workspaceRoots,
        temporaryWriteRoots: semantic.temporaryWriteRoots,
        environment: semantic.environment,
      }),
    })
  }
  const state: HbsTurnPermissionState = Object.freeze({
    [turnPermissionStateBrand]: true as const,
    ...semantic,
    stateDigest: digestState(semantic),
  })
  turnSessionSecurityInstanceSnapshots.set(state, input.sessionSecurityInstance)
  turnTrustedCatalogSnapshots.set(state, catalogSnapshot)
  if (approvalReviewBinding) turnApprovalReviewBindings.set(state, approvalReviewBinding)
  if (reviewerParentPermissionState) {
    reviewerParentTurnPermissionStates.set(state, reviewerParentPermissionState)
  }
  issuedTurnPermissionStates.add(state)
  if (principal.reviewerReadOnly) issuedReviewerReadOnlyTurnPermissionStates.add(state)
  return Object.freeze({ status: 'ready', state })
}

export function createHbsTurnPermissionState(
  input: CreateHbsTurnPermissionStateInput,
): HbsTurnPermissionStateResolution {
  const result = createHbsTurnPermissionStateInternal(input, Object.freeze({
    reviewerReadOnly: false,
  }))
  if (result.status === 'descriptor') {
    return unavailable('hbs_permission_turn_reviewer_binding_invalid')
  }
  return result
}

/**
 * Non-authorizing descriptor for prompt/tool-surface projection when reviewer
 * turn binding is deferred until Harness Core persists the durable user turn.
 * Never registers an executable TurnPermissionState capability.
 */
export function projectHbsDeferredTurnPermissionDescriptor(
  input: Omit<CreateHbsTurnPermissionStateInput, 'approvalReviewBinding'>,
): Readonly<HbsTurnPermissionPromptDescriptor> | undefined {
  const result = createHbsTurnPermissionStateInternal(input, Object.freeze({
    reviewerReadOnly: false,
    promptDescriptorOnly: true,
  }))
  return result.status === 'descriptor' ? result.descriptor : undefined
}

/** Main-private derivation for one Reviewer investigation. */
export function deriveHbsReviewerReadOnlyTurnPermissionState(input: Readonly<{
  parentPermissionState: unknown
  reviewBinding: unknown
  reviewerTurnId: unknown
}>): HbsTurnPermissionStateResolution {
  const parent = input.parentPermissionState
  const binding = input.reviewBinding
  const reviewerTurnId = normalizeIdentity(input.reviewerTurnId)
  if (
    !reviewerTurnId
    || !isIssuedHbsTurnPermissionState(parent)
    || parent.principalKind !== 'root-agent'
    || parent.reviewer !== 'reviewer'
    || !revalidateHbsTurnPermissionStateFilesystem(parent)
    || !revalidateHbsApprovalReviewTurnBinding(binding, {
      sessionId: parent.sessionId,
      turnId: parent.turnId,
      digest: parent.approvalReviewBindingDigest,
    })
  ) return unavailable('hbs_permission_turn_reviewer_binding_invalid')
  const sessionSecurityInstance = turnSessionSecurityInstanceSnapshots.get(parent)
  const catalogSnapshot = turnTrustedCatalogSnapshots.get(parent)
  if (!sessionSecurityInstance || !catalogSnapshot) {
    return unavailable('hbs_permission_turn_profile_snapshot_invalid')
  }
  const readOnlyProfile = resolveHbsTrustedPermissionProfileForWorkspace(catalogSnapshot, {
    profileId: HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
    policyCwd: parent.workspaceRoot,
    workspaceRoots: parent.workspaceRoots,
  })
  if (readOnlyProfile.status !== 'ready') {
    return unavailable('hbs_permission_turn_profile_snapshot_invalid')
  }
  const reviewerOwnerPermissionProfile = reviewerReadOnlyPermissionProfile(
    readOnlyProfile.profile.permissionProfile,
    parent.environment.config.permissionProfile.permissionProfile,
  )
  if (!reviewerOwnerPermissionProfile) {
    return unavailable('hbs_permission_turn_reviewer_parent_invalid')
  }
  const reviewerEnvironmentSelection = Object.freeze({
    environmentId: parent.environment.environmentId,
    cwd: parent.environment.cwd,
    workspaceRoots: parent.environment.workspaceRoots,
    config: parent.environment.configOrigin === 'owner'
      ? Object.freeze({
          state: 'ready' as const,
          allowLoginShell: parent.environment.config.allowLoginShell,
          ...(parent.environment.config.shell
            ? { shell: parent.environment.config.shell }
            : {}),
          permissionProfile: reviewerOwnerPermissionProfile,
          activePermissionProfile: Object.freeze({
            id: HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
          }),
          profileWorkspaceRoots:
            parent.environment.config.permissionProfile.profileWorkspaceRoots,
          selectedCapabilityRoots: parent.environment.config.selectedCapabilityRoots,
          configuredNetworkProxyConfig: parent.environment.config.configuredNetworkProxyConfig,
          ...(parent.environment.config.credentialBroker
            ? { credentialBroker: parent.environment.config.credentialBroker }
            : {}),
        })
      : Object.freeze({ state: 'from_thread' as const }),
  })
  const derived = createHbsTurnPermissionStateInternal({
    sessionId: parent.sessionId,
    turnId: reviewerTurnId,
    workspaceBinding: parent.workspaceBinding,
    selection: Object.freeze({
      schemaVersion: 1 as const,
      sessionId: parent.sessionId,
      profileId: HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
      approvalReviewer: 'user' as const,
      profileKind: 'built-in' as const,
      profileDigest: readOnlyProfile.profile.profileDigest,
      compilerVersion: readOnlyProfile.profile.compilerVersion,
      executionStatus: 'ready' as const,
      revision: parent.profileSelectionRevision,
      source: 'default' as const,
    }),
    sessionSecurityInstance,
    catalogSnapshot,
    environmentSelection: reviewerEnvironmentSelection,
    networkProxyFeatureEnabled: parent.environment.config.networkProxyFeatureEnabled,
    ...(parent.environment.config.credentialBroker
      ? { credentialBroker: parent.environment.config.credentialBroker }
      : {}),
    platform: parent.platform,
    sandboxImplementation: parent.sandboxImplementation,
    sandboxPrivateDesktop: parent.sandboxPrivateDesktop,
    allowLoginShell: parent.environment.config.allowLoginShell,
    shellEnvironmentPolicy: parent.shellEnvironmentPolicy,
  }, Object.freeze({
    reviewerReadOnly: true,
    reviewerParentPermissionState: parent,
  }))
  return derived.status === 'descriptor'
    ? unavailable('hbs_permission_turn_reviewer_parent_invalid')
    : derived
}

export function isIssuedHbsReviewerReadOnlyTurnPermissionState(
  value: unknown,
): boolean {
  return isIssuedHbsTurnPermissionState(value)
    && issuedReviewerReadOnlyTurnPermissionStates.has(value as object)
    && value.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY
    && value.approvalPolicy === 'never'
    && value.grantPolicy === 'baseline-only'
    && value.sandboxMode === 'read-only'
    && value.temporaryWriteRoots.length === 0
}

/** Main-private path projection used by Reviewer media reads before opening a descriptor. */
export function isHbsReviewerReadOnlyPathDenied(
  value: unknown,
  absolutePath: unknown,
): boolean {
  if (
    !isIssuedHbsReviewerReadOnlyTurnPermissionState(value)
    || !revalidateHbsTurnPermissionStateFilesystem(value)
    || typeof absolutePath !== 'string'
    || normalizeHostCanonicalAbsolutePath(absolutePath) !== absolutePath
  ) return true
  const resolution = resolveHbsPermissionProfileForWindows({
    permissionProfile: value.permissionProfile,
    workspaceRoots: value.workspaceRoots,
    temporaryWriteRoots: value.temporaryWriteRoots,
  })
  if (resolution.status !== 'ready') return true
  return resolution.permissions.file_system.entries.some((entry) => (
    denyEntryMatchesPath(entry, absolutePath, value.platform)
  ))
}

export function isIssuedHbsTurnPermissionState(
  value: unknown,
): value is Readonly<HbsTurnPermissionState> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedTurnPermissionStates.has(value as object)
}

/** Single canonical Full Access predicate shared across all tool, MCP, file, UI, and command gates. */
export function isHbsFullAccessTurn(
  state: Readonly<Pick<HbsTurnPermissionState, 'sandboxMode' | 'profileId' | 'approvalPolicy'>> | null | undefined,
): boolean {
  return Boolean(
    state
    && state.approvalPolicy === 'never'
    && (
      state.sandboxMode === 'danger-full-access'
      || state.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
    ),
  )
}

export function resolveHbsTurnApprovalReviewBinding(
  value: unknown,
): Readonly<ResolvedHbsApprovalReviewTurnBinding> | null {
  if (!isIssuedHbsTurnPermissionState(value)) return null
  const binding = turnApprovalReviewBindings.get(value)
  if (!binding || !value.approvalReviewBindingDigest) return null
  return revalidateHbsApprovalReviewTurnBinding(binding, {
    sessionId: value.sessionId,
    turnId: value.turnId,
    digest: value.approvalReviewBindingDigest,
  })
    && value.approvalAuthorizationContextDigest === binding.authorizationContext.digest
    && value.approvalReviewerOwnerDigest === binding.reviewerOwner.digest
    ? binding
    : null
}

export function markHbsUserInputRequestedDuringTurn(value: unknown): boolean {
  if (!isIssuedHbsTurnPermissionState(value)) return false
  userInputRequestedTurnPermissionStates.add(value)
  return true
}

export function wasHbsUserInputRequestedDuringTurn(value: unknown): boolean {
  return isIssuedHbsTurnPermissionState(value)
    && userInputRequestedTurnPermissionStates.has(value as object)
}

export function revalidateHbsTurnPermissionStateAuthority(
  value: unknown,
): value is Readonly<HbsTurnPermissionState> {
  if (!isIssuedHbsTurnPermissionState(value)) return false
  if (
    !isIssuedHbsEnvironmentPermissionSnapshot(value.environment)
    || value.environmentId !== value.environment.environmentId
    || value.environmentProfileDigest !== value.environment.environmentProfileDigest
    || value.workspaceRoots.length !== value.environment.workspaceRoots.length
    || !value.workspaceRoots.every((root, index) => sameHostPath(
      root,
      value.environment.workspaceRoots[index]!,
      value.platform,
    ))
    || (
      (value.reviewer === 'reviewer'
        || value.approvalReviewBindingDigest !== undefined
        || value.approvalAuthorizationContextDigest !== undefined
        || value.approvalReviewerOwnerDigest !== undefined)
      && !resolveHbsTurnApprovalReviewBinding(value)
    )
  ) return false
  const reviewerParentPermissionState = reviewerParentTurnPermissionStates.get(value)
  if (issuedReviewerReadOnlyTurnPermissionStates.has(value as object)) {
    if (
      !reviewerParentPermissionState
      || value.reviewerParentStateDigest !== reviewerParentPermissionState.stateDigest
      || !revalidateHbsTurnPermissionStateAuthority(reviewerParentPermissionState)
    ) return false
  } else if (
    reviewerParentPermissionState !== undefined
    || value.reviewerParentStateDigest !== undefined
  ) return false
  const sessionSecurityInstance = turnSessionSecurityInstanceSnapshots.get(value)
  const catalogSnapshot = turnTrustedCatalogSnapshots.get(value)
  if (
    !sessionSecurityInstance
    || sessionSecurityInstance.instanceDigest !== value.sessionSecurityInstanceDigest
    || !revalidateHbsSessionSecurityInstanceSnapshot(
      sessionSecurityInstance,
      value.sessionId,
    )
  ) return false
  if (
    !catalogSnapshot
    || !isIssuedHbsTrustedPermissionProfileCatalogSnapshot(catalogSnapshot)
    || catalogSnapshot.catalogDigest !== value.catalogDigest
  ) return false
  return true
}

export function revalidateHbsTurnPermissionStateFilesystem(
  value: unknown,
): value is Readonly<HbsTurnPermissionState> {
  if (!revalidateHbsTurnPermissionStateAuthority(value)) return false
  const reviewerParentPermissionState = reviewerParentTurnPermissionStates.get(value)
  if (
    issuedReviewerReadOnlyTurnPermissionStates.has(value as object)
    && (!reviewerParentPermissionState
      || !revalidateHbsTurnPermissionStateFilesystem(reviewerParentPermissionState))
  ) return false
  return value.workspaceIdentitySnapshots.every((snapshot) => (
    revalidateRuntimeCommandFilesystemIdentity({
      absolutePath: snapshot.workspaceRoot,
      kind: 'directory',
      expected: snapshot.rootIdentity,
      platform: value.platform,
    })
    && snapshot.protectedMetadata.every((metadata) => (
      revalidateRuntimeCommandFilesystemIdentity({
        absolutePath: metadata.absolutePath,
        kind: metadata.kind,
        expected: metadata.identity,
        platform: value.platform,
      })
    ))
  ))
    && value.readGrantIdentitySnapshots.every((snapshot) => (
      revalidateRuntimeCommandFilesystemIdentity({
        absolutePath: snapshot.readRoot,
        kind: snapshot.kind,
        expected: snapshot.identity,
        platform: value.platform,
      })
    ))
    && value.temporaryWriteRootIdentitySnapshots.every((snapshot) => (
      revalidateRuntimeCommandFilesystemIdentity({
        absolutePath: snapshot.temporaryWriteRoot,
        kind: 'directory',
        expected: snapshot.identity,
        platform: value.platform,
      })
    ))
}
