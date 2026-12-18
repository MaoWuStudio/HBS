// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'

interface SessionGenUiDraftLeaseBucket {
  generation: number
  directories: Set<string>
}

const sessionLeases = new Map<string, SessionGenUiDraftLeaseBucket>()

function normalizeComparePath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSameOrInside(parentPath: string, candidatePath: string): boolean {
  const normalizedParent = normalizeComparePath(parentPath)
  const normalizedCandidate = normalizeComparePath(candidatePath)
  if (normalizedParent === normalizedCandidate) return true
  const relative = process.platform === 'win32'
    ? path.win32.relative(normalizedParent, normalizedCandidate)
    : path.posix.relative(normalizedParent, normalizedCandidate)
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${process.platform === 'win32' ? path.win32.sep : path.posix.sep}`)
    && !(process.platform === 'win32' ? path.win32.isAbsolute(relative) : path.posix.isAbsolute(relative))
}

function verifyCanonicalExistingChain(draftsRoot: string, targetPath: string): boolean {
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
    if (normalizeComparePath(realCursor) !== normalizeComparePath(cursor)) return false
    return isSameOrInside(draftsRoot, realCursor)
  } catch {
    return false
  }
}

export function resolveCanonicalSessionUiDraftsRoot(): string | null {
  try {
    return path.join(resolveAppStorageBaseDir(), 'session-ui-drafts')
  } catch {
    return null
  }
}

export function grantGenUiDraftDirectoryLease(input: Readonly<{
  sessionId: string
  runtimeAuthorityGeneration: number
  canonicalDirectory: string
}>): void {
  const sessionId = input.sessionId.trim()
  if (!sessionId) throw new Error('gen_ui_draft_session_invalid')
  const draftsRoot = resolveCanonicalSessionUiDraftsRoot()
  if (!draftsRoot) throw new Error('gen_ui_draft_storage_unavailable')
  const resolvedTarget = path.resolve(input.canonicalDirectory)
  if (!isSameOrInside(draftsRoot, resolvedTarget) || normalizeComparePath(draftsRoot) === normalizeComparePath(resolvedTarget)) {
    throw new Error('gen_ui_draft_path_outside_managed_root')
  }
  if (!verifyCanonicalExistingChain(draftsRoot, resolvedTarget)) {
    throw new Error('gen_ui_draft_path_not_canonical')
  }
  const existing = sessionLeases.get(sessionId)
  if (!existing || existing.generation !== input.runtimeAuthorityGeneration) {
    sessionLeases.set(sessionId, {
      generation: input.runtimeAuthorityGeneration,
      directories: new Set([resolvedTarget]),
    })
    return
  }
  existing.directories.add(resolvedTarget)
}

export function matchLeasedGenUiDraftDirectory(input: Readonly<{
  sessionId: string
  canonicalPath: string
}>): string | null {
  const bucket = sessionLeases.get(input.sessionId)
  if (!bucket) return null
  if (getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== bucket.generation) {
    sessionLeases.delete(input.sessionId)
    return null
  }
  const draftsRoot = resolveCanonicalSessionUiDraftsRoot()
  if (!draftsRoot || !isSameOrInside(draftsRoot, input.canonicalPath)) {
    return null
  }
  for (const directory of bucket.directories) {
    if (isSameOrInside(directory, input.canonicalPath)) {
      if (!verifyCanonicalExistingChain(draftsRoot, input.canonicalPath)) return null
      return directory
    }
  }
  return null
}

export function snapshotLeasedGenUiDraftDirectories(
  sessionId: string,
): Readonly<{ draftsRoot: string; directories: readonly string[] }> | null {
  const bucket = sessionLeases.get(sessionId)
  if (!bucket) return null
  if (getMainSessionRuntimeAuthorityGeneration(sessionId) !== bucket.generation) {
    sessionLeases.delete(sessionId)
    return null
  }
  const draftsRoot = resolveCanonicalSessionUiDraftsRoot()
  if (!draftsRoot || bucket.directories.size === 0) return null
  return Object.freeze({
    draftsRoot,
    directories: Object.freeze([...bucket.directories]),
  })
}

export function clearGenUiDraftDirectoryLeasesForTests(): void {
  sessionLeases.clear()
}
