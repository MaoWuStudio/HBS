// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceSystemPathRequest } from '@shared/workspace/workspaceSystemPath'

type WorkspacePathEntry = Readonly<{ path: string }>

type ParsedAbsolutePath = Readonly<{
  rootKey: string
  segments: readonly string[]
  comparisonSegments: readonly string[]
}>

function parseAbsolutePath(value: string | null | undefined): ParsedAbsolutePath | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\\/gu, '/')
  if (!normalized) return null

  let rootKey: string
  let segments: string[]
  let caseInsensitive = false
  const driveMatch = /^([a-z]):\/(.*)$/iu.exec(normalized)
  if (driveMatch) {
    rootKey = `${driveMatch[1].toLowerCase()}:`
    segments = driveMatch[2].split('/').filter(Boolean)
    caseInsensitive = true
  } else if (normalized.startsWith('//')) {
    const parts = normalized.slice(2).split('/').filter(Boolean)
    if (parts.length < 2) return null
    rootKey = `//${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`
    segments = parts.slice(2)
    caseInsensitive = true
  } else if (normalized.startsWith('/')) {
    rootKey = '/'
    segments = normalized.slice(1).split('/').filter(Boolean)
  } else {
    return null
  }

  if (segments.some((segment) => segment === '.' || segment === '..')) return null
  return {
    rootKey,
    segments,
    comparisonSegments: caseInsensitive
      ? segments.map((segment) => segment.toLowerCase())
      : segments,
  }
}

function relativePathFromRoot(root: ParsedAbsolutePath, target: ParsedAbsolutePath): string | null {
  if (root.rootKey !== target.rootKey || root.segments.length > target.segments.length) return null
  for (let index = 0; index < root.comparisonSegments.length; index += 1) {
    if (root.comparisonSegments[index] !== target.comparisonSegments[index]) return null
  }
  return target.segments.slice(root.segments.length).join('/') || '.'
}

/**
 * Converts a UI target into the narrow workspace-relative request accepted by Main.
 * The deepest registered root wins so nested workspaces retain their own authority.
 */
export function resolveRegisteredWorkspaceSystemPathRequest(
  workspaces: readonly WorkspacePathEntry[],
  targetPath: string | null | undefined,
): WorkspaceSystemPathRequest | null {
  const parsedTarget = parseAbsolutePath(targetPath)
  if (!parsedTarget) return null

  return workspaces
    .flatMap((workspace) => {
      const parsedRoot = parseAbsolutePath(workspace.path)
      if (!parsedRoot) return []
      const relativePath = relativePathFromRoot(parsedRoot, parsedTarget)
      return relativePath
        ? [{ request: { folderPath: workspace.path, relativePath }, depth: parsedRoot.segments.length }]
        : []
    })
    .sort((left, right) => right.depth - left.depth)[0]?.request ?? null
}
