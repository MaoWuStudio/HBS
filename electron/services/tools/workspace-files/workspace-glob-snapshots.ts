// SPDX-License-Identifier: MPL-2.0
import { GLOB_HISTORY_MATCH_LIMIT, readGlobHistoryPath } from '@shared/tools/workspaceGlobResult'
import { compatibleIntegerArg } from './structured-tool-arguments'
import { MAX_STRUCTURED_GLOB_RESULTS } from './structured-workspace-file-contracts'
import type { SearchDirectory, SearchEntry } from './workspace-search-snapshots'

export interface WorkspaceGlobRow extends SearchEntry {
  basename: string
  sizeBytes?: number
  mtimeMs: number
  topLevel: string
  parent: SearchDirectory
}

export function workspaceGlobMatch(row: WorkspaceGlobRow) {
  return { path: row.path, basename: row.basename, kind: row.kind,
    ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }), modifiedTime: new Date(row.mtimeMs).toISOString() }
}

export interface GlobCapture {
  tool: 'glob'
  rows: readonly WorkspaceGlobRow[]
  path: string
  requestedPath: string
  pattern: string
  matchCount: number
  skippedCount: number
  scanLimited: boolean
  visitedEntries: number
}

export function selectGlobPage(snapshot: GlobCapture, args: Readonly<Record<string, unknown>>, index: number, at: (index: number) => string) {
  if (args.pattern !== undefined && (typeof args.pattern !== 'string' || args.pattern.trim() !== snapshot.pattern)
    || args.path !== undefined && args.path !== snapshot.path && args.path !== snapshot.requestedPath
    || args.preview !== undefined || args.timeout_ms !== undefined || args.include_other_workspaces !== undefined) {
    throw new Error('glob_cursor_query_mismatch')
  }
  const limit = compatibleIntegerArg(args, { canonicalKey: 'max_results', legacyKeys: [], minimum: 1, maximum: MAX_STRUCTURED_GLOB_RESULTS }) ?? 200
  const rows = snapshot.rows.slice(index, index + limit)
  const end = index + rows.length
  const scanComplete = !snapshot.scanLimited && snapshot.skippedCount === 0
  const complete = end === snapshot.rows.length && scanComplete && snapshot.rows.length === snapshot.matchCount
  const historyLimit = Math.min(limit, GLOB_HISTORY_MATCH_LIMIT)
  const omitted = rows.findIndex((row, offset) => offset >= GLOB_HISTORY_MATCH_LIMIT || !readGlobHistoryPath(row.path, row.basename))
  const selector = (position: number, max_results: number) => ({ cursor: at(position), max_results })
  return { rows, result: () => ({
    path: snapshot.path, pattern: snapshot.pattern, matchCount: snapshot.matchCount, visitedEntries: snapshot.visitedEntries,
    scanLimited: snapshot.scanLimited, skippedCount: snapshot.skippedCount, scanComplete, truncated: !complete, complete,
    ...(snapshot.rows.length === snapshot.matchCount ? {} : { retainedMatchCount: snapshot.rows.length }),
    fullList: selector(0, historyLimit), page: selector(index, historyLimit),
    ...(omitted < 0 ? {} : { historyNextGlob: selector(index + omitted, historyLimit) }),
    matches: rows.map(workspaceGlobMatch),
    nextGlob: end < snapshot.rows.length ? selector(end, limit) : null,
  }) }
}
