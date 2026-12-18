// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import type { PlanMutationAuthorityPort } from './plan-mutation-authority-port'
import type { MainOwnedWorkspaceAuthorityDependencies } from '../files/workspace-filesystem-authority-composition'
import { issueMainOwnedWorkspaceContext } from '../files/workspace-filesystem-authority-composition'
import {
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import {
  captureHostAuthorizedPathIdentity,
  captureHostReadablePathIdentity,
  copyHostAuthorizedFileAsync,
  createHostAuthorizedDirectory,
  removeHostAuthorizedPath,
  writeHostAuthorizedFile,
} from '../../sandbox/filesystem/host-authorized-file-mutation'
import {
  readCheckedHostFileBuffer,
  withCheckedHostReadableFile,
} from '../../sandbox/filesystem/host-authorized-file-read'
import { issueWorkbenchMediaPreviewUrl } from '../media/workbench-media-preview-registry'

function samePath(left: string, right: string): boolean {
  return normalizeFilesystemPathForComparison(left)
    === normalizeFilesystemPathForComparison(right)
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function resolveExactPath(
  context: Parameters<typeof resolvePathWithinToolExecutionContext>[0],
  requestedPath: string,
  mode: 'read' | 'write',
) {
  const lexicalPath = path.resolve(requestedPath)
  const resolved = resolvePathWithinToolExecutionContext(context, lexicalPath, mode)
  if (!samePath(resolved.absolutePath, lexicalPath)) {
    throw new Error(`Plan path traverses a symbolic link or junction: ${lexicalPath}`)
  }
  return resolved
}

function sameStableIdentity(
  left: ReturnType<typeof captureHostReadablePathIdentity>,
  right: ReturnType<typeof captureHostReadablePathIdentity>,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.mode === right.mode
    && left.kind === right.kind
}

function ensureHostAuthorizedDirectoryTree(input: Parameters<
  PlanMutationAuthorityPort['ensureHostAuthorizedDirectoryTree']
>[0]): void {
  const workspaceRoot = input.context.workspaceRoot
  if (!workspaceRoot) throw new Error('plan_project_workspace_binding_unavailable')
  const target = resolveExactPath(input.context, input.target.absolutePath, 'write')
  const relativePath = path.relative(workspaceRoot, target.absolutePath)
  if (
    relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
  ) throw new Error('plan_project_path_outside_registered_workspace')

  let currentPath = path.resolve(workspaceRoot)
  captureHostAuthorizedPathIdentity({
    context: input.context,
    target: resolveExactPath(input.context, currentPath, 'write'),
    allowedKinds: ['directory'],
  })
  for (const segment of relativePath.split(path.sep).filter(Boolean)) {
    currentPath = path.join(currentPath, segment)
    const current = resolveExactPath(input.context, currentPath, 'write')
    try {
      captureHostAuthorizedPathIdentity({
        context: input.context,
        target: current,
        allowedKinds: ['directory'],
      })
    } catch (error) {
      if (!isMissingPathError(error)) throw error
      createHostAuthorizedDirectory({ context: input.context, target: current })
    }
  }
  resolveExactPath(input.context, target.absolutePath, 'write')
}

function listHostAuthorizedDirectory(input: Parameters<
  PlanMutationAuthorityPort['listHostAuthorizedDirectory']
>[0]) {
  const target = resolveExactPath(input.context, input.target.absolutePath, 'read')
  const initialIdentity = captureHostReadablePathIdentity({
    context: input.context,
    target,
    allowedKinds: ['directory'],
  })
  const entries = fs.readdirSync(target.absolutePath, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) {
        return []
      }
      try {
        const child = resolveExactPath(input.context, path.join(target.absolutePath, entry.name), 'read')
        const identity = captureHostReadablePathIdentity({
          context: input.context,
          target: child,
          allowedKinds: [entry.isDirectory() ? 'directory' : 'file'],
        })
        return [Object.freeze({
          name: entry.name,
          kind: identity.kind,
          byteLength: Number(identity.byteLength),
          modifiedAtMs: Number(BigInt(identity.modifiedAtNs) / 1_000_000n),
        })]
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (/reparse|symbolic link|junction/iu.test(msg)) {
          return []
        }
        throw error
      }
    })
  const finalIdentity = captureHostReadablePathIdentity({
    context: input.context,
    target: resolveExactPath(input.context, target.absolutePath, 'read'),
    allowedKinds: ['directory'],
  })
  if (!sameStableIdentity(initialIdentity, finalIdentity)) {
    throw new Error(`Plan directory changed while it was being listed: ${target.absolutePath}`)
  }
  return Object.freeze(entries)
}

/**
 * Plan is an app feature, not a command-sandbox capability. Project-backed
 * records still need a narrow Main-owned filesystem binding so persisted path
 * text from Renderer/session metadata cannot become write authority.
 */
export function createMainOwnedPlanMutationAuthorityPort(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
): PlanMutationAuthorityPort {
  const port: PlanMutationAuthorityPort = {
    resolveHostWorkspaceWriteContext: ({ folderPath, sessionId }) => {
      try {
        return issueMainOwnedWorkspaceContext(dependencies, {
          folderPath,
          accessMode: 'workspace-write',
          sessionId,
          actor: 'main-agent',
          persistence: sessionId ? 'session' : 'workspace',
        })
      } catch {
        return null
      }
    },
    resolvePathWithinToolExecutionContext,
    releaseHostWorkspaceWriteContext: releaseMainWorkspaceToolExecutionContext,
    ensureHostAuthorizedDirectoryTree,
    captureHostAuthorizedPathIdentity,
    readHostAuthorizedFile: ({ context, target }) => {
      const checked = readCheckedHostFileBuffer({
        context,
        target: resolveExactPath(context, target.absolutePath, 'read'),
      })
      return Object.freeze({
        content: checked.buffer,
        byteLength: checked.stats.size,
        modifiedAtMs: checked.stats.mtimeMs,
      })
    },
    inspectHostAuthorizedFile: ({ context, target }) => withCheckedHostReadableFile({
      context,
      target: resolveExactPath(context, target.absolutePath, 'read'),
      read: ({ stats }) => Object.freeze({
        byteLength: stats.size,
        modifiedAtMs: stats.mtimeMs,
      }),
    }),
    listHostAuthorizedDirectory,
    writeHostAuthorizedFile,
    copyHostAuthorizedFileAsync,
    removeHostAuthorizedPath,
    issueHostAuthorizedMediaPreviewUrl: ({ context, target }) => (
      withCheckedHostReadableFile({
        context,
        target: resolveExactPath(context, target.absolutePath, 'read'),
        read: ({ descriptor, resolvedPath }) => issueWorkbenchMediaPreviewUrl({
          descriptor,
          absolutePath: resolvedPath.absolutePath,
        }),
      })
    ),
  }
  return Object.freeze(port)
}
