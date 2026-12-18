// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileNode } from '@shared/workspace/workspaceFiles'

export type FileNode = WorkspaceFileNode

export function collectFolderPaths(nodes: FileNode[], maxDepth: number, depth = 0): string[] {
  if (depth >= maxDepth) return []
  const paths: string[] = []
  for (const node of nodes) {
    if (node.isFolder) {
      paths.push(node.path)
      if (node.children) {
        paths.push(...collectFolderPaths(node.children, maxDepth, depth + 1))
      }
    }
  }
  return paths
}

export function filterFileTree(nodes: FileNode[], query: string): FileNode[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return nodes
  }

  return nodes.flatMap((node) => {
    const selfMatches = node.name.toLowerCase().includes(normalized) || node.path.toLowerCase().includes(normalized)
    if (!node.isFolder) {
      return selfMatches ? [node] : []
    }

    const filteredChildren = node.children ? filterFileTree(node.children, normalized) : undefined
    if (selfMatches || (filteredChildren?.length ?? 0) > 0) {
      return [{
        ...node,
        children: filteredChildren,
      }]
    }
    return []
  })
}

export function findFirstFilePath(nodes: FileNode[]): string | null {
  for (const node of nodes) {
    if (!node.isFolder) {
      return node.path
    }
    const childPath = findFirstFilePath(node.children ?? [])
    if (childPath) {
      return childPath
    }
  }
  return null
}

export function resolveSelectableFilePath(
  nodes: FileNode[],
  preferredPaths: Array<string | null | undefined> = [],
): string {
  for (const rawPath of preferredPaths) {
    const path = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (path && treeContainsPath(nodes, path)) {
      return path
    }
  }
  return findFirstFilePath(nodes) ?? ''
}

export function treeContainsPath(nodes: FileNode[], targetPath: string): boolean {
  for (const node of nodes) {
    if (node.path === targetPath) {
      return true
    }
    if (node.isFolder && treeContainsPath(node.children ?? [], targetPath)) {
      return true
    }
  }
  return false
}

export function deriveWorksurfaceTree(
  nodes: FileNode[],
  preferredPaths: Array<string | null | undefined> = [],
): FileNode[] {
  const nextNodes = [...nodes]
  const seen = new Set<string>()

  for (const node of nodes) {
    seen.add(node.path)
  }

  for (const rawPath of preferredPaths) {
    const path = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!path || treeContainsPath(nextNodes, path) || seen.has(path)) {
      continue
    }

    nextNodes.unshift({
      name: path.split('/').pop() || path,
      path,
      isFolder: false,
    })
    seen.add(path)
  }

  return nextNodes
}

export function sortFileTreeByPinnedPaths(
  nodes: FileNode[],
  pinnedPaths: Iterable<string>,
): FileNode[] {
  const pinned = new Set(
    [...pinnedPaths]
      .filter((path): path is string => typeof path === 'string')
      .map((path) => path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
      .filter(Boolean),
  )

  return sortNodesRecursively(nodes, pinned)
}

function sortNodesRecursively(nodes: FileNode[], pinned: Set<string>): FileNode[] {
  const nextNodes = nodes.map((node) => (
    node.isFolder
      ? {
        ...node,
        children: node.children ? sortNodesRecursively(node.children, pinned) : undefined,
      }
      : { ...node }
  ))

  return nextNodes.sort((left, right) => {
    if (left.isFolder && !right.isFolder) return -1
    if (!left.isFolder && right.isFolder) return 1

    if (!left.isFolder && !right.isFolder) {
      const leftPinned = pinned.has(left.path)
      const rightPinned = pinned.has(right.path)
      if (leftPinned !== rightPinned) {
        return leftPinned ? -1 : 1
      }
    }

    return left.name.localeCompare(right.name)
  })
}
