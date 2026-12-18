// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import path from 'path'
import {
  globExplicitlyTargetsIgnoredPath,
  globPatternToRegExp,
  createGlobDescendantMatcher,
  normalizeGlobPath,
  shouldSkipDefaultGlobPath,
} from './workspace-glob-pattern'
import type { StructuredWorkspaceDocumentProjection } from './structured-workspace-file-contracts'
import {
  compareWorkspaceDisplayOrder,
  formatStructuredReadPath,
  isAbsolutePathExcludedByDocumentPolicy,
} from './structured-workspace-path-support'

// The caller supplies newest-first, authorized matches, grouped relative to the search root.
export function previewGlobByDirectory<T extends { topLevel: string }>(sorted: T[], limit: number) {
  const groups = new Map<string, T[]>()
  for (const row of sorted) {
    const group = groups.get(row.topLevel)
    if (group) group.push(row)
    else groups.set(row.topLevel, [row])
  }
  const coverage = { observedTopLevelCount: groups.size, shownTopLevelCount: Math.min(groups.size, limit) }
  if (sorted.length <= limit) return { matches: sorted, ...coverage }
  const matches: T[] = []
  let active = [...groups.values()]
  for (let round = 0; matches.length < limit && active.length; round++) {
    const next: T[][] = []
    for (const group of active) {
      matches.push(group[round]!)
      if (matches.length === limit) break
      if (round + 1 < group.length) next.push(group)
    }
    active = next
  }
  return { matches, ...coverage }
}

export type StructuredTraversalBudget = {
  deadlineAt: number
  maxEntries: number
  visitedEntries: number
  exhausted: boolean
  signal?: AbortSignal
}

export function createStructuredTraversalBudget(
  signal?: AbortSignal,
  timeoutMs?: number,
): StructuredTraversalBudget {
  return {
    deadlineAt: timeoutMs === undefined ? Infinity : Date.now() + timeoutMs,
    maxEntries: Infinity,
    visitedEntries: 0,
    exhausted: false,
    signal,
  }
}

export function throwIfStructuredTraversalAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('Structured filesystem observation was cancelled')
  error.name = 'AbortError'
  throw error
}

export function consumeStructuredTraversalEntry(
  budget: StructuredTraversalBudget,
  _depth: number,
): boolean {
  throwIfStructuredTraversalAborted(budget.signal)
  if (
    budget.visitedEntries >= budget.maxEntries
    || Date.now() >= budget.deadlineAt
  ) {
    budget.exhausted = true
    return false
  }
  budget.visitedEntries += 1
  return true
}

export async function collectWorkspaceGlobMatches(
  workspaceRoot: string,
  searchRootAbsolutePath: string,
  searchRootRelativePath: string,
  pattern: string,
  maxResults: number,
  policy: StructuredWorkspaceDocumentProjection,
  projectAsAbsolute = false,
  signal?: AbortSignal,
) {
  const matcher = globPatternToRegExp(pattern)
  const mayMatchDescendant = createGlobDescendantMatcher(pattern)
  const explicitIgnoredTarget = globExplicitlyTargetsIgnoredPath(searchRootRelativePath, pattern)
  const budget = createStructuredTraversalBudget(signal)
  const found: Array<{
    path: string
    basename: string
    kind: 'file' | 'directory'
    sizeBytes?: number
    modifiedTime?: string
    mtimeMs: number
  }> = []

  const walk = async (absolutePath: string, depth: number): Promise<void> => {
    if (budget.exhausted) return
    throwIfStructuredTraversalAborted(signal)
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(absolutePath, { withFileTypes: true })
    } catch {
      return
    }

    const directories: string[] = []
    for (const entry of entries.sort((left, right) => compareWorkspaceDisplayOrder(left.name, right.name))) {
      if (!consumeStructuredTraversalEntry(budget, depth)) return
      if (entry.isSymbolicLink()) continue
      const childPath = path.join(absolutePath, entry.name)
      const relativePath = formatStructuredReadPath(workspaceRoot, childPath, projectAsAbsolute)
      if (isAbsolutePathExcludedByDocumentPolicy(policy, workspaceRoot, childPath)) {
        continue
      }
      if (shouldSkipDefaultGlobPath(relativePath, explicitIgnoredTarget)) {
        continue
      }

      let stats: fs.Stats
      try {
        // lstat is deliberate: an external read root does not authorize a
        // nested reparse target merely because a traversal encountered it.
        stats = await fs.promises.lstat(childPath)
      } catch {
        continue
      }
      if (stats.isSymbolicLink()) continue
      const kind = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : null
      if (!kind) {
        continue
      }

      const relativeToSearchRoot = normalizeGlobPath(path.relative(searchRootAbsolutePath, childPath))
      const workspaceRelative = normalizeGlobPath(relativePath)
      if (matcher.test(relativeToSearchRoot) || matcher.test(workspaceRelative)) {
        found.push({
          path: workspaceRelative,
          basename: entry.name,
          kind,
          ...(kind === 'file' ? { sizeBytes: stats.size } : {}),
          modifiedTime: new Date(stats.mtimeMs).toISOString(),
          mtimeMs: stats.mtimeMs,
        })
      }

      if (kind === 'directory' && (mayMatchDescendant(relativeToSearchRoot) || mayMatchDescendant(workspaceRelative))) directories.push(childPath)
    }
    for (const directory of directories) {
      if (budget.exhausted) return
      await walk(directory, depth + 1)
    }
  }

  await walk(searchRootAbsolutePath, 0)
  const sorted = found.sort((left, right) => (
    right.mtimeMs - left.mtimeMs
    || compareWorkspaceDisplayOrder(left.path, right.path)
  ))
  return {
    matchCount: sorted.length,
    truncated: budget.exhausted || sorted.length > maxResults,
    scanLimited: budget.exhausted,
    visitedEntries: budget.visitedEntries,
    matches: sorted.slice(0, maxResults).map(({ mtimeMs: _mtimeMs, ...match }) => match),
  }
}
