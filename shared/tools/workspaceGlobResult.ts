// SPDX-License-Identifier: MPL-2.0

export interface WorkspaceGlobPageSelector {
  cursor: string
  max_results: number
}

export const MAX_WORKSPACE_GLOB_RESULTS = 1_000
export const GLOB_HISTORY_MATCH_LIMIT = MAX_WORKSPACE_GLOB_RESULTS

export function readGlobPageSelector(value: unknown): WorkspaceGlobPageSelector | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { cursor, max_results } = value as Partial<WorkspaceGlobPageSelector>
  if (typeof cursor !== 'string' || !/^glob:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(cursor)
    || typeof max_results !== 'number' || !Number.isSafeInteger(max_results) || max_results < 1 || max_results > MAX_WORKSPACE_GLOB_RESULTS) return undefined
  return { cursor, max_results }
}

export function readSafeGlobResultPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (
    !value
    || /[\u0000-\u001f\u007f]/.test(value)
    || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)
  ) {
    return undefined
  }

  const normalized = value.replace(/\\/g, '/')
  if (isAbsoluteGlobResultPath(normalized.trimStart()) && !isAbsoluteGlobResultPath(normalized)) return undefined
  const segments = normalized.trim().split('/')
  if (segments.some((segment) => segment === '..')) {
    return undefined
  }
  return normalized
}

export function isGlobResultPathWithinRoot(rootPath: string, matchPath: string): boolean {
  const rootAbsolute = isAbsoluteGlobResultPath(rootPath)
  if (rootAbsolute !== isAbsoluteGlobResultPath(matchPath)) {
    return false
  }
  const comparableRoot = comparableGlobResultPath(rootPath)
  const comparableMatch = comparableGlobResultPath(matchPath)
  if (!rootAbsolute && (comparableRoot === '.' || comparableRoot === '')) {
    return true
  }
  return comparableMatch === comparableRoot || comparableMatch.startsWith(`${comparableRoot}/`)
}

function isAbsoluteGlobResultPath(value: string): boolean {
  return /^[A-Za-z]:\//.test(value) || value.startsWith('//') || value.startsWith('/')
}

function comparableGlobResultPath(value: string): string {
  const normalized = value.replace(/\/+$/, '')
  return /^[A-Za-z]:\//.test(value) || value.startsWith('//')
    ? normalized.toLocaleLowerCase('en-US')
    : normalized
}

function isLikelyAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

export function readSafeRelativePath(value: unknown): string | undefined {
  // A shortened path can name a different file. Omit it when the replay field cannot hold it exactly.
  if (typeof value !== 'string' || !value || value.length > 2048 || isLikelyAbsolutePath(value.trimStart())) return undefined
  const normalized = value.replace(/\\/g, '/')
  if (normalized.trim().split('/').some((segment) => segment === '..')) return undefined
  return normalized
}

export function readGlobHistoryPath(path: unknown, basename: unknown): string | undefined {
  return typeof basename === 'string' && basename.length > 0 && basename.length <= 512 ? readSafeRelativePath(path) : undefined
}
