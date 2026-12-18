// SPDX-License-Identifier: MPL-2.0
import { strictIntegerArg } from './structured-tool-arguments'
import { selectGrepContentRows, type GrepContentCapture, type GrepLinePosition } from './workspace-grep-content'
import type { SearchEntry } from './workspace-search-snapshots'

export interface WorkspaceGrepRow extends SearchEntry {
  kind: 'file'
  displayPath: string
  binary: boolean
  count?: number
}

type GrepCaptureBase = {
  tool: 'grep'
  root: SearchEntry
  path: string
  pattern: string
  multiline?: boolean
  pageSize: number
  skippedCount: number
  truncationReason?: string
}

export type GrepCapture = GrepCaptureBase & (
  | { outputMode: 'files_with_matches' | 'count'; rows: readonly WorkspaceGrepRow[]; countUnit: 'lines' | 'matches' }
  | { outputMode: 'content'; content: GrepContentCapture; columnLimit: number }
)

export function selectGrepPage(snapshot: GrepCapture, args: Readonly<Record<string, unknown>>, index: number,
  at: (index: number, position?: GrepLinePosition) => string, position?: GrepLinePosition) {
  if (Object.keys(args).some(key => args[key] !== undefined && key !== 'cursor' && key !== 'page_size' && !(key === 'column_limit' && snapshot.outputMode === 'content'))) {
    throw new Error('grep_cursor_query_mismatch')
  }
  const pageSize = strictIntegerArg(args, 'page_size', 1) ?? snapshot.pageSize
  const scanComplete = snapshot.truncationReason === undefined
  const scan = { path: snapshot.path, pattern: snapshot.pattern, ...(snapshot.multiline ? { multiline: true } : {}), outputMode: snapshot.outputMode, skippedCount: snapshot.skippedCount,
    scanComplete, ...(snapshot.truncationReason ? { truncationReason: snapshot.truncationReason } : {}) }
  if (snapshot.outputMode === 'content') {
    const columnLimit = strictIntegerArg(args, 'column_limit', 1) ?? snapshot.columnLimit
    const selected = selectGrepContentRows(snapshot.content, index, position, pageSize, columnLimit)
    const selector = (i: number, pos?: GrepLinePosition) => ({ cursor: at(i, pos), page_size: pageSize, column_limit: columnLimit })
    return { rows: selected.sources.length ? selected.sources : [snapshot.root], result: async (check: () => void, signal: AbortSignal) => {
      const { rows, matchCount, binaryMatchCount, nextIndex, nextPosition } = await selected.disclose(check, signal)
      check()
      const more = nextIndex < snapshot.content.rows.length
      return { ...scan, rows, matchCount, binaryMatchCount, complete: scanComplete && !more, truncated: !scanComplete || more,
        ...(rows.length ? { page: selector(index, position) } : {}), nextGrep: more ? selector(nextIndex, nextPosition) : null }
    } }
  }
  const rows = snapshot.rows.slice(index, index + pageSize)
  const end = index + rows.length
  const more = end < snapshot.rows.length
  return { rows: rows.length ? rows : [snapshot.root], result: () => ({
    ...scan,
    ...(snapshot.outputMode === 'count' ? {
      countUnit: snapshot.countUnit,
      counts: rows.map(row => row.binary ? { path: row.displayPath, binary: true } : { path: row.displayPath, count: row.count }),
    } : { matches: rows.map(row => row.displayPath) }),
    fileCount: rows.length, binaryMatchCount: rows.filter(row => row.binary).length,
    complete: scanComplete && !more, truncated: !scanComplete || more,
    ...(rows.length ? { page: { cursor: at(index), page_size: pageSize } } : {}),
    nextGrep: more ? { cursor: at(end), page_size: pageSize } : null,
  }) }
}
