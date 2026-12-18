// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
  ToolFilesystemOperation,
} from '@shared/tools/toolExecutionContext'

function comparisonPath(value: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalized = pathApi.normalize(value)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isSameOrInside(
  candidate: string,
  root: string,
  platform: NodeJS.Platform,
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const candidateKey = comparisonPath(candidate, platform)
  const rootKey = comparisonPath(root, platform)
  if (candidateKey === rootKey) return true
  const relative = pathApi.relative(root, candidate)
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative)
}

function canonicalExistingPath(value: string): string {
  const canonical = fs.realpathSync.native(value)
  if (!path.isAbsolute(canonical)) {
    throw new Error('hbs_command_path_not_absolute')
  }
  return canonical
}

/**
 * Canonicalizes existing command prerequisites after a Main-issued baseline
 * Grant. This function reports path facts only; the compiled PermissionProfile
 * and native Windows sandbox remain the access boundary.
 */
export function resolveHbsCommandPathWithinContext(
  context: Readonly<ToolExecutionContext>,
  requestedPath: string,
  operation: ToolFilesystemOperation,
  platform: NodeJS.Platform = process.platform,
): Readonly<ResolvedToolExecutionPath> {
  if (operation !== 'read' && operation !== 'execute') {
    throw new Error('hbs_command_path_operation_invalid')
  }
  if (typeof requestedPath !== 'string' || !requestedPath || requestedPath.includes('\0')) {
    throw new Error('hbs_command_path_invalid')
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const workspaceRoot = context.workspaceRoot
  if (!workspaceRoot || !pathApi.isAbsolute(workspaceRoot) || workspaceRoot.includes('\0')) {
    throw new Error('hbs_command_workspace_invalid')
  }
  const requestedAbsolutePath = pathApi.isAbsolute(requestedPath)
    ? pathApi.normalize(requestedPath)
    : pathApi.resolve(workspaceRoot, requestedPath)
  const canonicalWorkspaceRoot = canonicalExistingPath(workspaceRoot)
  const absolutePath = canonicalExistingPath(requestedAbsolutePath)
  const insideWorkspace = isSameOrInside(absolutePath, canonicalWorkspaceRoot, platform)
  const scopeRoot = insideWorkspace
    ? canonicalWorkspaceRoot
    : pathApi.parse(absolutePath).root
  if (!scopeRoot || !pathApi.isAbsolute(scopeRoot)) {
    throw new Error('hbs_command_scope_root_invalid')
  }
  const scopeRelativePath = pathApi.relative(scopeRoot, absolutePath) || '.'
  const relativePath = insideWorkspace
    ? pathApi.relative(canonicalWorkspaceRoot, absolutePath) || '.'
    : absolutePath
  return Object.freeze({
    relativePath,
    absolutePath,
    insideWorkspace,
    scopeRoot,
    scopeRelativePath,
    displayPath: insideWorkspace ? relativePath : absolutePath,
  })
}
