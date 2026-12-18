// SPDX-License-Identifier: MPL-2.0
export const DEFAULT_GREP_PAGE_COLUMNS = 2_000

export interface WorkspaceGrepMatchPreview {
  startColumn: number
  endColumn: number
  text: string
}

export type WorkspaceGrepContentRow =
  | { path: string; kind: 'binary' }
  | {
      path: string
      kind: 'match' | 'context'
      line: number
      startColumn: number
      endColumn: number
      lineComplete: boolean
      text: string
      firstMatchColumn?: number
      matchPreview?: WorkspaceGrepMatchPreview
    }

function readGrepMatchPreview(value: unknown): WorkspaceGrepMatchPreview | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { startColumn, endColumn, text } = value as Record<string, unknown>
  if (typeof text !== 'string'
    || typeof startColumn !== 'number' || !Number.isSafeInteger(startColumn) || startColumn < 1
    || typeof endColumn !== 'number' || !Number.isSafeInteger(endColumn) || endColumn < startColumn - 1) return undefined
  return { startColumn, endColumn, text }
}

export function readGrepContentRow(value: unknown): WorkspaceGrepContentRow | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { path, kind, line, startColumn, endColumn, lineComplete, text, firstMatchColumn, matchPreview } = value as Record<string, unknown>
  if (typeof path !== 'string' || !path) return undefined
  if (kind === 'binary') return { path, kind }
  if ((kind !== 'match' && kind !== 'context') || typeof text !== 'string' || typeof lineComplete !== 'boolean'
    || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
    || typeof startColumn !== 'number' || !Number.isSafeInteger(startColumn) || startColumn < 1
    || typeof endColumn !== 'number' || !Number.isSafeInteger(endColumn) || endColumn < startColumn - 1) return undefined
  if (firstMatchColumn !== undefined && (typeof firstMatchColumn !== 'number' || !Number.isSafeInteger(firstMatchColumn) || firstMatchColumn < 1)) {
    return undefined
  }
  const preview = matchPreview === undefined ? undefined : readGrepMatchPreview(matchPreview)
  if (matchPreview !== undefined && !preview) return undefined
  return {
    path,
    kind,
    line,
    startColumn,
    endColumn,
    lineComplete,
    text,
    ...(firstMatchColumn === undefined ? {} : { firstMatchColumn }),
    ...(preview === undefined ? {} : { matchPreview: preview }),
  }
}

export interface WorkspaceGrepPageSelector {
  cursor: string
  page_size: number
  column_limit?: number
}

export function readGrepPageSelector(value: unknown): WorkspaceGrepPageSelector | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { cursor, page_size, column_limit } = value as Partial<WorkspaceGrepPageSelector>
  if (typeof cursor !== 'string' || !/^grep:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(cursor)
    || typeof page_size !== 'number' || !Number.isSafeInteger(page_size) || page_size < 1) return undefined
  if (column_limit !== undefined && (!Number.isSafeInteger(column_limit) || column_limit < 1)) return undefined
  return { cursor, page_size, ...(column_limit === undefined ? {} : { column_limit }) }
}

/** A one-row preview can still clip a long line. Retry from the same position with a smaller column window. */
export function narrowGrepPage(page: WorkspaceGrepPageSelector): WorkspaceGrepPageSelector {
  return { cursor: page.cursor, page_size: 1, ...(page.column_limit === undefined ? {} :
    { column_limit: Math.max(1, Math.floor(Math.min(DEFAULT_GREP_PAGE_COLUMNS, page.column_limit) / 2)) }) }
}
