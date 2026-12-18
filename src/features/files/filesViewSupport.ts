// SPDX-License-Identifier: MPL-2.0
/** File-view path normalization, recovery projection, and tree helpers. */

import { useI18n } from '@/i18n/I18nProvider'

import type { WorkspaceFileRecoveryGroupKey, WorkspaceFileRecoveryRecord, WorkspacePathMutationResult } from '@shared/workspace/workspaceFiles'

import type { FileNode } from './components/fileTree'

export interface FilesMenuActionItem {
  id: string
  label: string
  disabled?: boolean
  separator?: boolean
  groupHeader?: boolean
}

export function normalizeExpandedFolderPaths(paths: string[]): string[] {
  if (!Array.isArray(paths)) {
    return []
  }

  return [...new Set(
    paths
      .filter((expandedPath): expandedPath is string => typeof expandedPath === 'string')
      .map((expandedPath) => expandedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
      .filter(Boolean),
  )].sort((left, right) => left.localeCompare(right))
}

export function normalizePinnedFilePaths(paths: string[]): string[] {
  if (!Array.isArray(paths)) {
    return []
  }

  return [...new Set(
    paths
      .filter((pinnedPath): pinnedPath is string => typeof pinnedPath === 'string')
      .map((pinnedPath) => pinnedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
      .filter(Boolean),
  )].sort((left, right) => left.localeCompare(right))
}

export function areStringListsEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  return left.every((value, index) => value === right[index])
}

export function buildWorkspaceDraftKey(ownerScope: string, relativePath: string) {
  return `${ownerScope}::${relativePath}`
}

export function isWritableTextEncoding(encoding?: string | null) {
  const normalized = (encoding ?? '').trim().toLowerCase()
  return !normalized || normalized === 'utf-8' || normalized === 'utf8' || normalized === 'utf-16le' || normalized === 'utf16le'
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }

  const tagName = target.tagName.toLowerCase()
  return target.isContentEditable || tagName === 'input' || tagName === 'textarea' || tagName === 'select'
}

export function normalizeTreePath(path: string | null | undefined): string {
  return (typeof path === 'string' ? path : '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
}

export function normalizeWorkspacePathForCompare(path: string | null | undefined): string {
  return (typeof path === 'string' ? path : '')
    .replace(/[\\/]+$/g, '')
    .replace(/\\/g, '/')
    .toLowerCase()
}

export function getParentFolderPath(relativePath: string): string {
  const normalized = normalizeTreePath(relativePath)
  const parts = normalized.split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

export function getEntryBasename(relativePath: string): string {
  const normalized = normalizeTreePath(relativePath)
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

export type FilesViewTranslator = ReturnType<typeof useI18n>['t']

export function unwrapRemoteErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/u, '')
    .replace(/^Error:\s*/u, '')
    .trim()
}

export function resolveWorkspaceMutationErrorMessage(
  t: FilesViewTranslator,
  error: unknown,
  options?: { targetName?: string },
): string {
  const message = unwrapRemoteErrorMessage(error)
  switch (message) {
    case 'Target entry already exists':
    case 'Target file already exists':
    case 'Target folder already exists':
      return t('filesView.fileActions.targetExists', { name: options?.targetName || '' })
    case 'Entry name cannot be empty':
    case 'File path cannot be empty':
    case 'Folder path cannot be empty':
      return t('filesView.fileActions.nameEmpty')
    case 'Entry name is invalid':
      return t('filesView.fileActions.nameInvalid')
    case 'Parent folder does not exist':
      return t('filesView.fileActions.parentMissing')
    case 'Target folder does not exist':
      return t('filesView.fileActions.targetFolderMissing')
    case 'Cannot move a folder into itself':
    case 'Cannot copy a folder into itself':
      return t('filesView.fileActions.cannotRelocateIntoSelf')
    default:
      return message || t('filesView.fileActions.unknownFailed')
  }
}

export function buildAbsoluteWorkspaceEntryPath(workspacePath: string, relativePath: string): string {
  const normalizedWorkspace = workspacePath.replace(/[\\/]+$/g, '')
  const normalizedRelative = normalizeTreePath(relativePath)
  if (!normalizedRelative) {
    return normalizedWorkspace
  }

  const separator = normalizedWorkspace.includes('\\') ? '\\' : '/'
  return `${normalizedWorkspace}${separator}${normalizedRelative.replace(/\//g, separator)}`
}

export function findFileTreeNode(nodes: FileNode[], targetPath: string): FileNode | null {
  const normalizedTarget = normalizeTreePath(targetPath)
  for (const node of nodes) {
    if (node.path === normalizedTarget) {
      return node
    }
    const child = findFileTreeNode(node.children ?? [], normalizedTarget)
    if (child) {
      return child
    }
  }
  return null
}

export type FileOperationHistoryOperation = 'create' | 'rename' | 'move' | 'copy' | 'import' | 'delete' | 'write'

export interface FileOperationHistoryEntry {
  id: string
  operation: FileOperationHistoryOperation
  path: string
  kind: 'file' | 'folder'
  createdAt: number
  previousPath?: string | null
  recoveryId?: string | null
}

export interface FileRecoveryGroupEntry {
  id: string
  groupKey: WorkspaceFileRecoveryGroupKey
  operation: WorkspaceFileRecoveryRecord['operation']
  records: WorkspaceFileRecoveryRecord[]
  createdAt: string
}

export const terminalPathOperationJobStatuses = new Set(['completed', 'failed', 'cancelled'])
export const MAX_REVEALED_PATH_ATTEMPTS = 256

export function rememberRevealedPathAttempt(attempts: Set<string>, key: string): boolean {
  if (attempts.delete(key)) {
    attempts.add(key)
    return false
  }
  attempts.add(key)
  while (attempts.size > MAX_REVEALED_PATH_ATTEMPTS) {
    const oldest = attempts.values().next().value
    if (typeof oldest !== 'string') break
    attempts.delete(oldest)
  }
  return true
}

export function formatFileRecoveryTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function getAncestorFolderPaths(relativePath: string): string[] {
  const parts = normalizeTreePath(relativePath).split('/').filter(Boolean)
  parts.pop()

  const ancestors: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    ancestors.push(parts.slice(0, index + 1).join('/'))
  }
  return ancestors
}

export function isSameOrDescendantPath(parentPath: string, targetPath: string): boolean {
  const parent = normalizeTreePath(parentPath)
  const target = normalizeTreePath(targetPath)
  if (!parent) {
    return Boolean(target)
  }
  return target === parent || target.startsWith(`${parent}/`)
}

export function remapPathForMutation(pathValue: string, previousPath: string, nextPath: string, kind: WorkspacePathMutationResult['kind']): string {
  const normalizedPath = normalizeTreePath(pathValue)
  const previous = normalizeTreePath(previousPath)
  const next = normalizeTreePath(nextPath)
  if (!previous || !next) {
    return normalizedPath
  }
  if (kind === 'file') {
    return normalizedPath === previous ? next : normalizedPath
  }
  if (normalizedPath === previous) {
    return next
  }
  if (normalizedPath.startsWith(`${previous}/`)) {
    return `${next}/${normalizedPath.slice(previous.length + 1)}`
  }
  return normalizedPath
}

export function remapWorkspaceDraftRecords<T>(
  records: Record<string, T>,
  ownerScope: string,
  previousPath: string,
  nextPath: string,
  kind: WorkspacePathMutationResult['kind'],
): Record<string, T> {
  const previousPrefix = `${ownerScope}::${normalizeTreePath(previousPath)}`
  let changed = false
  const nextRecords: Record<string, T> = {}

  for (const [key, value] of Object.entries(records)) {
    if (kind === 'file') {
      if (key === previousPrefix) {
        nextRecords[buildWorkspaceDraftKey(ownerScope, nextPath)] = value
        changed = true
      } else {
        nextRecords[key] = value
      }
      continue
    }

    if (key === previousPrefix || key.startsWith(`${previousPrefix}/`)) {
      const relativePath = key.slice(`${ownerScope}::`.length)
      nextRecords[buildWorkspaceDraftKey(
        ownerScope,
        remapPathForMutation(relativePath, previousPath, nextPath, kind),
      )] = value
      changed = true
      continue
    }

    nextRecords[key] = value
  }

  return changed ? nextRecords : records
}

export function removeWorkspaceDraftRecordsUnderPath<T>(
  records: Record<string, T>,
  ownerScope: string,
  removedPath: string,
  kind: WorkspacePathMutationResult['kind'],
): Record<string, T> {
  const prefix = `${ownerScope}::${normalizeTreePath(removedPath)}`
  let changed = false
  const nextRecords: Record<string, T> = {}

  for (const [key, value] of Object.entries(records)) {
    const shouldRemove = kind === 'file'
      ? key === prefix
      : key === prefix || key.startsWith(`${prefix}/`)
    if (shouldRemove) {
      changed = true
      continue
    }
    nextRecords[key] = value
  }

  return changed ? nextRecords : records
}

export function findFirstFolderPath(nodes: FileNode[]): string | null {
  for (const node of nodes) {
    if (node.isFolder) {
      return node.path
    }
  }
  return null
}

export function mergeDirectoryChildren(nodes: FileNode[], folderPath: string, children: FileNode[]): FileNode[] {
  const normalizedFolderPath = normalizeTreePath(folderPath)
  if (!normalizedFolderPath) {
    return children
  }

  return nodes.map((node) => {
    if (!node.isFolder) {
      return node
    }

    if (node.path === normalizedFolderPath) {
      return {
        ...node,
        children,
      }
    }

    if (!node.children) {
      return node
    }

    return {
      ...node,
      children: mergeDirectoryChildren(node.children, normalizedFolderPath, children),
    }
  })
}
