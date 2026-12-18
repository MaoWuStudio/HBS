// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import {
  getProjectMemoryStorageRoot,
  isProjectMemoryStorageRelocated,
  isWithinProjectMemoryStorageRoot,
  resolveProjectMemoryStoragePath,
} from '../../workspace/project-memory-storage'

import {
  normalizeHostCanonicalAbsolutePath,
  resolveHbsPermissionProfileForWindows,
  comparisonPath,
  type HbsFileSystemSandboxEntry,
} from '../../sandbox/permission-profile'
import {
  isIssuedHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState,
} from './turn-permission-state'
import {
  matchLeasedPluginAuthoringDirectory,
  snapshotLeasedPluginAuthoringDirectories,
} from './plugin-authoring-lease'
import {
  matchLeasedGenUiDraftDirectory,
  snapshotLeasedGenUiDraftDirectories,
} from './gen-ui-draft-lease'
import { denyGlobMatches, pathIsSameOrInside, pathRuleMatches, pathSpecificity, strongerEntry, type MatchingEntry } from './turn-filesystem-rules'
import type { HbsWorkerReadAuthoritySnapshot } from './turn-filesystem-read-evaluator'

export type HbsTurnFilesystemOperation = 'read' | 'write'

export type HbsTurnFilesystemAccessDecision = Readonly<
  | {
      decision: 'allow'
      operation: HbsTurnFilesystemOperation
      targetPath: string
      effectiveAccess: 'read' | 'write'
      matchedPath: string
    }
  | {
      decision: 'deny'
      operation: HbsTurnFilesystemOperation
      targetPath: string
      reasonCode:
        | 'hbs_permission_turn_state_invalid_or_stale'
        | 'hbs_permission_target_not_host_canonical'
        | 'hbs_permission_profile_unavailable'
        | 'hbs_permission_profile_glob_invalid'
        | 'hbs_permission_profile_no_matching_path_rule'
        | 'hbs_permission_profile_read_denied'
        | 'hbs_permission_profile_write_denied'
    }
>

type CachedTurnFilesystemProfile = {
  readonly resolution: ReturnType<typeof resolveHbsPermissionProfileForWindows>
  readonly logicalMemoryPath: string
  readonly logicalMemoryKey: string
  readonly projectMemoryWriteEntries: readonly Readonly<HbsFileSystemSandboxEntry>[]
  memoryStoreRoot: string | undefined
  ownMemoryStorageKey: string | undefined
}

// Issued turn states are immutable. Only the pure profile expansion is reused;
// session incarnation, filesystem identities and path-specific rules are rechecked below.
const resolvedProfiles = new WeakMap<object, CachedTurnFilesystemProfile>()

function getCachedTurnFilesystemProfile(
  permissionState: Readonly<HbsTurnPermissionState>,
): CachedTurnFilesystemProfile {
  const { platform } = permissionState
  const api = platform === 'win32' ? path.win32 : path.posix
  const currentMemoryRoot = getProjectMemoryStorageRoot()
  let cached = resolvedProfiles.get(permissionState)
  if (!cached) {
    const resolution = resolveHbsPermissionProfileForWindows({
      permissionProfile: permissionState.permissionProfile,
      workspaceRoots: permissionState.workspaceRoots,
      temporaryWriteRoots: permissionState.temporaryWriteRoots,
    })
    const logicalMemoryPath = api.join(permissionState.workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH)
    const metadataRootKey = comparisonPath(api.join(permissionState.workspaceRoot, '.hongbaoshu'), platform)
    const projectMemoryWriteEntries = resolution.status === 'ready'
      ? resolution.permissions.file_system.entries.filter((entry) => !(
          entry.access === 'read'
          && entry.missing_path_behavior === 'skip'
          && entry.path.type === 'path'
          && comparisonPath(entry.path.path, platform) === metadataRootKey
        ))
      : []
    const ownMemoryStoragePath = resolveProjectMemoryStoragePath(permissionState.workspaceRoot)
    cached = {
      resolution,
      logicalMemoryPath,
      logicalMemoryKey: comparisonPath(logicalMemoryPath, platform),
      projectMemoryWriteEntries,
      memoryStoreRoot: currentMemoryRoot,
      ownMemoryStorageKey: ownMemoryStoragePath
        ? comparisonPath(ownMemoryStoragePath, platform)
        : undefined,
    }
    resolvedProfiles.set(permissionState, cached)
  } else if (cached.memoryStoreRoot !== currentMemoryRoot) {
    const ownMemoryStoragePath = resolveProjectMemoryStoragePath(permissionState.workspaceRoot)
    cached.memoryStoreRoot = currentMemoryRoot
    cached.ownMemoryStorageKey = ownMemoryStoragePath
      ? comparisonPath(ownMemoryStoragePath, platform)
      : undefined
  }
  return cached
}

function deny(
  operation: HbsTurnFilesystemOperation,
  targetPath: string,
  reasonCode: Extract<HbsTurnFilesystemAccessDecision, { decision: 'deny' }>['reasonCode'],
): HbsTurnFilesystemAccessDecision {
  return Object.freeze({ decision: 'deny', operation, targetPath, reasonCode })
}

/**
 * Host-only path decision for structured workspace tools.
 *
 * The native command Sandbox remains the execution authority for commands. This
 * evaluator mirrors its path specificity rules so HBS-hosted CRUD cannot turn a
 * fine-grained PermissionProfile into the coarse `sandboxMode` projection.
 */
export function evaluateHbsTurnFilesystemPathAccess(input: Readonly<{
  permissionState: unknown
  operation: HbsTurnFilesystemOperation
  canonicalPath: string
  assumeTurnFilesystemVerified?: boolean
}>): HbsTurnFilesystemAccessDecision {
  const targetPath = input.canonicalPath
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || (!input.assumeTurnFilesystemVerified && !revalidateHbsTurnPermissionStateFilesystem(input.permissionState))
  ) {
    return deny(input.operation, targetPath, 'hbs_permission_turn_state_invalid_or_stale')
  }
  const { platform } = input.permissionState
  const canonicalPath = normalizeHostCanonicalAbsolutePath(targetPath, platform)
  if (!canonicalPath || canonicalPath !== targetPath) {
    return deny(input.operation, targetPath, 'hbs_permission_target_not_host_canonical')
  }

  const profile = input.permissionState.permissionProfile
  if (profile.type === 'disabled') {
    return Object.freeze({
      decision: 'allow',
      operation: input.operation,
      targetPath: canonicalPath,
      effectiveAccess: 'write',
      matchedPath: ':disabled',
    })
  }
  const cachedProfile = getCachedTurnFilesystemProfile(input.permissionState)
  const { resolution } = cachedProfile
  if (resolution.status !== 'ready') {
    return deny(input.operation, canonicalPath, 'hbs_permission_profile_unavailable')
  }

  const canonicalKey = comparisonPath(canonicalPath, platform)
  const relocatedOwnMemoryTarget = Boolean(cachedProfile.ownMemoryStorageKey)
    && canonicalKey === cachedProfile.ownMemoryStorageKey
  if (
    cachedProfile.memoryStoreRoot !== undefined
    && !relocatedOwnMemoryTarget
    && isWithinProjectMemoryStorageRoot(canonicalPath)
  ) {
    return deny(
      input.operation,
      canonicalPath,
      input.operation === 'read'
        ? 'hbs_permission_profile_read_denied'
        : 'hbs_permission_profile_write_denied',
    )
  }
  const { logicalMemoryPath } = cachedProfile
  const evaluationPath = relocatedOwnMemoryTarget ? logicalMemoryPath : canonicalPath

  // The built-in workspace profile protects HBS metadata for commands. Its
  // user-editable project memory is an exact-file exception for structured
  // file tools only. Custom/owner profiles and all explicit rules stay intact.
  const projectMemoryWrite = input.operation === 'write'
    && input.permissionState.profileKind === 'built-in'
    && input.permissionState.profileId === ':workspace'
    && input.permissionState.environment.configOrigin === 'thread'
    && (
      relocatedOwnMemoryTarget
      || (!isProjectMemoryStorageRelocated()
        && canonicalKey === cachedProfile.logicalMemoryKey)
    )
  const entries = projectMemoryWrite
    ? cachedProfile.projectMemoryWriteEntries
    : resolution.permissions.file_system.entries
  for (const entry of entries) {
    const globMatch = denyGlobMatches(entry, canonicalPath, platform)
    const logicalGlobMatch = relocatedOwnMemoryTarget ? denyGlobMatches(entry, evaluationPath, platform) : 'no-match'
    if (globMatch === 'invalid' || logicalGlobMatch === 'invalid') {
      return deny(input.operation, canonicalPath, 'hbs_permission_profile_glob_invalid')
    }
    if (globMatch === 'match' || logicalGlobMatch === 'match') {
      return deny(
        input.operation,
        canonicalPath,
        input.operation === 'read'
          ? 'hbs_permission_profile_read_denied'
          : 'hbs_permission_profile_write_denied',
      )
    }
  }

  let effective = null as MatchingEntry | null
  const foldMatch = (candidate: MatchingEntry | null) => {
    if (!candidate) return
    effective = effective ? strongerEntry(effective, candidate) : candidate
  }
  if (relocatedOwnMemoryTarget) {
    for (const entry of entries) {
      const matched = pathRuleMatches(entry, canonicalPath, input.operation, platform)
      if (matched && matched.specificity > 1) foldMatch(matched)
    }
  }
  for (const entry of entries) {
    foldMatch(pathRuleMatches(entry, evaluationPath, input.operation, platform))
  }
  if (input.operation === 'write') {
    for (const root of resolution.permissions.temporary_write_roots) {
      if (pathIsSameOrInside(root, canonicalPath, platform)) {
        foldMatch(Object.freeze({
          access: 'write',
          specificity: pathSpecificity(root, platform),
          matchedPath: root,
        }))
      }
    }
  }
  const leasedAuthoringDir = matchLeasedPluginAuthoringDirectory({
    sessionId: input.permissionState.sessionId,
    canonicalPath,
  })
  if (leasedAuthoringDir) {
    foldMatch(Object.freeze({
      access: input.permissionState.sandboxMode === 'read-only' ? 'read' : 'write',
      specificity: pathSpecificity(leasedAuthoringDir, platform),
      matchedPath: leasedAuthoringDir,
    }))
  }
  const leasedGenUiDraftDir = matchLeasedGenUiDraftDirectory({
    sessionId: input.permissionState.sessionId,
    canonicalPath,
  })
  if (leasedGenUiDraftDir) {
    foldMatch(Object.freeze({
      access: input.permissionState.sandboxMode === 'read-only' ? 'read' : 'write',
      specificity: pathSpecificity(leasedGenUiDraftDir, platform),
      matchedPath: leasedGenUiDraftDir,
    }))
  }
  if (!effective) {
    return deny(
      input.operation,
      canonicalPath,
      'hbs_permission_profile_no_matching_path_rule',
    )
  }
  const allowed = input.operation === 'read'
    ? effective.access === 'read' || effective.access === 'write'
    : effective.access === 'write'
  if (!allowed) {
    return deny(
      input.operation,
      canonicalPath,
      input.operation === 'read'
        ? 'hbs_permission_profile_read_denied'
        : 'hbs_permission_profile_write_denied',
    )
  }
  return Object.freeze({
    decision: 'allow',
    operation: input.operation,
    targetPath: canonicalPath,
    effectiveAccess: effective.access === 'write' ? 'write' : 'read',
    matchedPath: effective.matchedPath,
  })
}

export function snapshotHbsTurnFilesystemReadAuthority(
  permissionState: unknown,
): HbsWorkerReadAuthoritySnapshot | null {
  if (
    !isIssuedHbsTurnPermissionState(permissionState)
    || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
  ) {
    return null
  }
  const profile = permissionState.permissionProfile
  if (profile.type === 'disabled') {
    return Object.freeze({
      kind: 'turn-permission',
      workspaceRoot: permissionState.workspaceRoot,
      platform: permissionState.platform,
      sandboxMode: permissionState.sandboxMode,
      profileStatus: 'disabled',
      entries: Object.freeze([]),
      logicalMemoryPath: (permissionState.platform === 'win32' ? path.win32 : path.posix).join(permissionState.workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH),
    })
  }
  const cachedProfile = getCachedTurnFilesystemProfile(permissionState)
  if (cachedProfile.resolution.status !== 'ready') {
    return Object.freeze({
      kind: 'turn-permission',
      workspaceRoot: permissionState.workspaceRoot,
      platform: permissionState.platform,
      sandboxMode: permissionState.sandboxMode,
      profileStatus: 'unavailable',
      entries: Object.freeze([]),
      logicalMemoryPath: cachedProfile.logicalMemoryPath,
    })
  }
  return Object.freeze({
    kind: 'turn-permission',
    workspaceRoot: permissionState.workspaceRoot,
    platform: permissionState.platform,
    sandboxMode: permissionState.sandboxMode,
    profileStatus: 'ready',
    entries: cachedProfile.resolution.permissions.file_system.entries,
    logicalMemoryPath: cachedProfile.logicalMemoryPath,
    ...(cachedProfile.memoryStoreRoot !== undefined
      ? { memoryStoreRoot: cachedProfile.memoryStoreRoot }
      : {}),
    ...(cachedProfile.ownMemoryStorageKey !== undefined
      ? { ownMemoryStorageKey: cachedProfile.ownMemoryStorageKey }
      : {}),
    leasedAuthoring: snapshotLeasedPluginAuthoringDirectories(permissionState.sessionId),
    leasedGenUiDrafts: snapshotLeasedGenUiDraftDirectories(permissionState.sessionId),
  })
}
