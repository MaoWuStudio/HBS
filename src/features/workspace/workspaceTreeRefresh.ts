// SPDX-License-Identifier: MPL-2.0
import type {
  WorkspaceDirectoryListing,
  WorkspaceFileNode,
  WorkspaceFileOperationContext,
} from '@shared/workspace/workspaceFiles'

export const MAX_INCREMENTAL_WORKSPACE_WATCH_DIRECTORIES = 200

export interface WorkspaceDirectoryReadBridge {
  listWorkspaceDirectories?: (
    folderPath: string,
    relativePaths: string[],
    context?: WorkspaceFileOperationContext | null,
  ) => Promise<WorkspaceDirectoryListing[]>
  listWorkspaceDirectory?: (
    folderPath: string,
    relativePath?: string,
    context?: WorkspaceFileOperationContext | null,
  ) => Promise<WorkspaceFileNode[]>
  listWorkspaceFiles?: (
    folderPath: string,
    maxDepth?: number,
    context?: WorkspaceFileOperationContext | null,
  ) => Promise<WorkspaceFileNode[]>
}

export interface WorkspaceDirectoryRefreshPlan {
  fullRefresh: boolean
  relativePaths: string[]
}

function normalizeRelativePath(value: string | null | undefined): string {
  return (typeof value === 'string' ? value : '')
    .replace(/\\/gu, '/')
    .replace(/^\/+|\/+$/gu, '')
    .trim()
}

function collectLoadedDirectoryPaths(
  nodes: readonly WorkspaceFileNode[],
  output: Set<string>,
): void {
  for (const node of nodes) {
    if (!node.isFolder) continue
    const normalizedPath = normalizeRelativePath(node.path)
    if (node.children !== undefined) {
      output.add(normalizedPath)
      collectLoadedDirectoryPaths(node.children, output)
    }
  }
}

export function planWorkspaceDirectoryRefresh(
  tree: readonly WorkspaceFileNode[],
  candidatePaths: Iterable<string>,
  limit = MAX_INCREMENTAL_WORKSPACE_WATCH_DIRECTORIES,
): WorkspaceDirectoryRefreshPlan {
  const loadedDirectoryPaths = new Set<string>([''])
  collectLoadedDirectoryPaths(tree, loadedDirectoryPaths)

  const relativePaths: string[] = []
  const seen = new Set<string>()
  for (const candidatePath of candidatePaths) {
    const normalizedPath = normalizeRelativePath(candidatePath)
    if (seen.has(normalizedPath) || !loadedDirectoryPaths.has(normalizedPath)) continue
    seen.add(normalizedPath)
    relativePaths.push(normalizedPath)
    if (relativePaths.length > limit) {
      return { fullRefresh: true, relativePaths: [] }
    }
  }

  return { fullRefresh: false, relativePaths }
}

export async function readWorkspaceDirectoryListings(input: Readonly<{
  bridge: WorkspaceDirectoryReadBridge
  workspacePath: string
  relativePaths: readonly string[]
  context?: WorkspaceFileOperationContext | null
}>): Promise<WorkspaceDirectoryListing[]> {
  const relativePaths = [...new Set(input.relativePaths.map(normalizeRelativePath))]
  if (relativePaths.length === 0) return []

  if (input.bridge.listWorkspaceDirectories) {
    const listings = await input.bridge.listWorkspaceDirectories(
      input.workspacePath,
      relativePaths,
      input.context,
    )
    const requestedPaths = new Set(relativePaths)
    return Array.isArray(listings)
      ? listings.filter((listing) => (
          listing
          && requestedPaths.has(normalizeRelativePath(listing.relativePath))
          && Array.isArray(listing.nodes)
        )).map((listing) => ({
          relativePath: normalizeRelativePath(listing.relativePath),
          nodes: listing.nodes,
        }))
      : []
  }

  return await Promise.all(relativePaths.map(async (relativePath) => {
    if (input.bridge.listWorkspaceDirectory) {
      return {
        relativePath,
        nodes: await input.bridge.listWorkspaceDirectory(
          input.workspacePath,
          relativePath,
          input.context,
        ),
      }
    }
    if (!relativePath && input.bridge.listWorkspaceFiles) {
      return {
        relativePath,
        nodes: await input.bridge.listWorkspaceFiles(input.workspacePath, 12, input.context),
      }
    }
    throw new Error('Directory listing is unavailable')
  }))
}

function indexTreeNodes(
  nodes: readonly WorkspaceFileNode[],
  output: Map<string, WorkspaceFileNode>,
): void {
  for (const node of nodes) {
    output.set(normalizeRelativePath(node.path), node)
    if (node.children) indexTreeNodes(node.children, output)
  }
}

function preserveLoadedDescendants(
  nodes: readonly WorkspaceFileNode[],
  previousNodes: ReadonlyMap<string, WorkspaceFileNode>,
  invalidatedDirectoryPaths: ReadonlySet<string>,
): WorkspaceFileNode[] {
  return nodes.map((node) => {
    if (!node.isFolder) return node
    const normalizedPath = normalizeRelativePath(node.path)
    const previous = previousNodes.get(normalizedPath)
    if (
      node.children === undefined
      && previous?.isFolder
      && previous.children !== undefined
      && !invalidatedDirectoryPaths.has(normalizedPath)
    ) {
      return { ...node, children: previous.children }
    }
    if (node.children !== undefined) {
      return {
        ...node,
        children: preserveLoadedDescendants(
          node.children,
          previousNodes,
          invalidatedDirectoryPaths,
        ),
      }
    }
    return node
  })
}

function mergeDirectoryChildren(
  nodes: readonly WorkspaceFileNode[],
  folderPath: string,
  children: WorkspaceFileNode[],
): WorkspaceFileNode[] {
  if (!folderPath) return children
  return nodes.map((node) => {
    if (!node.isFolder) return node
    if (normalizeRelativePath(node.path) === folderPath) {
      return { ...node, children }
    }
    return node.children === undefined
      ? node
      : { ...node, children: mergeDirectoryChildren(node.children, folderPath, children) }
  })
}

export function applyWorkspaceDirectoryListings(
  tree: readonly WorkspaceFileNode[],
  listings: readonly WorkspaceDirectoryListing[],
  invalidatedDirectoryPaths: Iterable<string> = [],
): WorkspaceFileNode[] {
  const previousNodes = new Map<string, WorkspaceFileNode>()
  indexTreeNodes(tree, previousNodes)
  const invalidated = new Set([...invalidatedDirectoryPaths].map(normalizeRelativePath))
  const orderedListings = [...listings].sort((left, right) => (
    normalizeRelativePath(left.relativePath).split('/').filter(Boolean).length
    - normalizeRelativePath(right.relativePath).split('/').filter(Boolean).length
  ))

  let nextTree = [...tree]
  for (const listing of orderedListings) {
    const relativePath = normalizeRelativePath(listing.relativePath)
    const children = preserveLoadedDescendants(listing.nodes, previousNodes, invalidated)
    nextTree = mergeDirectoryChildren(nextTree, relativePath, children)
  }
  return nextTree
}
