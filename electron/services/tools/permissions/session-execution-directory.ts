// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { issueMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { resolveMainHbsWorkspaceBinding, revalidateMainHbsWorkspaceBinding, type HbsMainWorkspaceBinding } from './main-workspace-binding'

// These bindings provide a cwd without adding a project to the user's workspace
// registry. Files are durable session outputs, not disposable command scratch.
const sessionDirectories = new WeakSet<object>()

export function isMainSessionExecutionDirectory(binding: unknown): boolean {
  return binding !== null && typeof binding === 'object'
    && sessionDirectories.has(binding) && revalidateMainHbsWorkspaceBinding(binding)
}

export function resolveMainSessionExecutionDirectory(sessionId: string, options: { create?: boolean } = {}): Readonly<HbsMainWorkspaceBinding> {
  const key = createHash('sha256').update(sessionId).digest('hex')
  let canonical = resolveAppStorageBaseDir()
  for (const segment of ['session-work', key]) {
    const directory = path.join(canonical, segment)
    if (options.create !== false) {
      try { fs.mkdirSync(directory) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const stats = fs.lstatSync(directory)
    canonical = fs.realpathSync.native(directory)
    if (!stats.isDirectory() || stats.isSymbolicLink() || path.relative(directory, canonical)) {
      throw new Error('session_execution_directory_invalid')
    }
  }
  const result = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [canonical],
    registeredWorkspaces: [{ id: `session-directory:${key}`, path: canonical, sessionId }] })
  if (result.status !== 'ready') throw new Error(result.reasonCode)
  sessionDirectories.add(result.binding)
  return result.binding
}

export function issueMainSessionDirectoryContext(binding: Readonly<HbsMainWorkspaceBinding>, input: {
  sessionId: string
  accessMode: 'read-only' | 'workspace-write'
  actor?: ToolExecutionContext['actor']
  persistence?: ToolExecutionContext['persistence']
}): ToolExecutionContext {
  return issueMainWorkspaceToolExecutionContext({
    workspaceId: binding.workspaceId, rootPath: binding.canonicalPath, ...input,
    revalidateRegistration: () => isMainSessionExecutionDirectory(binding) && binding.sessionId === input.sessionId
      && path.relative(binding.canonicalPath, fs.realpathSync.native(binding.registeredPath)) === '',
  })
}

export function inheritMainSessionExecutionDirectory(parent: Readonly<HbsMainWorkspaceBinding>, sessionId: string): Readonly<HbsMainWorkspaceBinding> {
  if (!isMainSessionExecutionDirectory(parent)) throw new Error('session_execution_directory_invalid')
  const result = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [parent.canonicalPath],
    registeredWorkspaces: [{ id: parent.workspaceId, path: parent.registeredPath, sessionId }] })
  if (result.status !== 'ready') throw new Error(result.reasonCode)
  sessionDirectories.add(result.binding)
  return result.binding
}
