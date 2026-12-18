// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import {
  normalizeHostCanonicalAbsolutePath,
  comparisonPath,
  type HbsFileSystemSandboxEntry,
} from '../../sandbox/permission-profile'

import { denyGlobMatches, pathIsSameOrInside, pathRuleMatches, pathSpecificity, strongerEntry, type MatchingEntry } from './turn-filesystem-rules'

export type HbsWorkerReadAuthoritySnapshot = Readonly<
  | {
      kind: 'manual-workspace-root'
      workspaceRoot: string
      platform: NodeJS.Platform
    }
  | {
      kind: 'turn-permission'
      workspaceRoot: string
      platform: NodeJS.Platform
      sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
      profileStatus: 'disabled' | 'unavailable' | 'ready'
      entries: readonly Readonly<HbsFileSystemSandboxEntry>[]
      logicalMemoryPath: string
      memoryStoreRoot?: string
      ownMemoryStorageKey?: string
      leasedAuthoring?: Readonly<{ authoringRoot: string; directories: readonly string[] }> | null
      leasedGenUiDrafts?: Readonly<{ draftsRoot: string; directories: readonly string[] }> | null
    }
>

function verifyCanonicalExistingChain(
  managedRoot: string,
  targetPath: string,
  platform: NodeJS.Platform,
): boolean {
  let cursor = path.resolve(targetPath)
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor)
    if (parent === cursor) return false
    cursor = parent
  }
  try {
    const stats = fs.lstatSync(cursor)
    if (stats.isSymbolicLink()) return false
    const realCursor = fs.realpathSync.native(cursor)
    if (comparisonPath(realCursor, platform) !== comparisonPath(cursor, platform)) {
      return false
    }
    return pathIsSameOrInside(managedRoot, realCursor, platform)
  } catch {
    return false
  }
}

function matchLeasedSnapshotDirectory(
  lease: Readonly<{ root: string; directories: readonly string[] }>,
  canonicalPath: string,
  platform: NodeJS.Platform,
): string | null {
  if (!pathIsSameOrInside(lease.root, canonicalPath, platform)) {
    return null
  }
  for (const directory of lease.directories) {
    if (pathIsSameOrInside(directory, canonicalPath, platform)) {
      if (!verifyCanonicalExistingChain(lease.root, canonicalPath, platform)) return null
      return directory
    }
  }
  return null
}

export function assertWorkerSnapshotReadPathAllowed(
  snapshot: HbsWorkerReadAuthoritySnapshot,
  canonicalTarget: string,
): void {
  if (snapshot.kind === 'manual-workspace-root') {
    if (!pathIsSameOrInside(snapshot.workspaceRoot, canonicalTarget, snapshot.platform)) {
      throw new Error('workspace_path_outside_registered_root')
    }
    return
  }

  const canonicalPath = normalizeHostCanonicalAbsolutePath(canonicalTarget, snapshot.platform)
  if (!canonicalPath || canonicalPath !== canonicalTarget) {
    throw new Error('hbs_permission_target_not_host_canonical')
  }
  if (snapshot.profileStatus === 'disabled') return
  if (snapshot.profileStatus !== 'ready') {
    throw new Error('hbs_permission_profile_unavailable')
  }

  const canonicalKey = comparisonPath(canonicalPath, snapshot.platform)
  const relocatedOwnMemoryTarget = Boolean(snapshot.ownMemoryStorageKey)
    && canonicalKey === snapshot.ownMemoryStorageKey
  if (
    snapshot.memoryStoreRoot !== undefined
    && !relocatedOwnMemoryTarget
    && pathIsSameOrInside(snapshot.memoryStoreRoot, canonicalPath, snapshot.platform)
  ) {
    throw new Error('hbs_permission_profile_read_denied')
  }

  const evaluationPath = relocatedOwnMemoryTarget ? snapshot.logicalMemoryPath : canonicalPath
  for (const entry of snapshot.entries) {
    const globMatch = denyGlobMatches(entry, canonicalPath, snapshot.platform)
    const logicalGlobMatch = relocatedOwnMemoryTarget ? denyGlobMatches(entry, evaluationPath, snapshot.platform) : 'no-match'
    if (globMatch === 'invalid' || logicalGlobMatch === 'invalid') {
      throw new Error('hbs_permission_profile_glob_invalid')
    }
    if (globMatch === 'match' || logicalGlobMatch === 'match') {
      throw new Error('hbs_permission_profile_read_denied')
    }
  }

  let effective = null as MatchingEntry | null
  const foldMatch = (candidate: MatchingEntry | null) => {
    if (!candidate) return
    effective = effective ? strongerEntry(effective, candidate) : candidate
  }
  if (relocatedOwnMemoryTarget) {
    for (const entry of snapshot.entries) {
      const matched = pathRuleMatches(entry, canonicalPath, 'read', snapshot.platform)
      if (matched && matched.specificity > 1) foldMatch(matched)
    }
  }
  for (const entry of snapshot.entries) {
    foldMatch(pathRuleMatches(entry, evaluationPath, 'read', snapshot.platform))
  }
  if (snapshot.leasedAuthoring) {
    const leasedDir = matchLeasedSnapshotDirectory(
      { root: snapshot.leasedAuthoring.authoringRoot, directories: snapshot.leasedAuthoring.directories },
      canonicalPath,
      snapshot.platform,
    )
    if (leasedDir) {
      foldMatch(Object.freeze({
        access: snapshot.sandboxMode === 'read-only' ? 'read' : 'write',
        specificity: pathSpecificity(leasedDir, snapshot.platform),
        matchedPath: leasedDir,
      }))
    }
  }
  if (snapshot.leasedGenUiDrafts) {
    const leasedDir = matchLeasedSnapshotDirectory(
      { root: snapshot.leasedGenUiDrafts.draftsRoot, directories: snapshot.leasedGenUiDrafts.directories },
      canonicalPath,
      snapshot.platform,
    )
    if (leasedDir) {
      foldMatch(Object.freeze({
        access: snapshot.sandboxMode === 'read-only' ? 'read' : 'write',
        specificity: pathSpecificity(leasedDir, snapshot.platform),
        matchedPath: leasedDir,
      }))
    }
  }
  if (!effective) {
    throw new Error('hbs_permission_profile_no_matching_path_rule')
  }
  if (effective.access !== 'read' && effective.access !== 'write') {
    throw new Error('hbs_permission_profile_read_denied')
  }
}
