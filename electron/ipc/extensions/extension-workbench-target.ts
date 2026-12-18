// SPDX-License-Identifier: MPL-2.0
import type { ExtensionWorkbenchContext } from '@shared/extensions/extensionContracts'
import { getSessionById, getSessionSecurityInstanceId, isSessionTrashedMetadata } from '../../services/persistence/database/app-database'
import { WorkspaceRegistryService } from '../../services/workspace/registry/workspace-registry-service'
import { normalizeFilesystemPathForComparison } from '../../services/sandbox/filesystem/filesystem-path-normalization'
import { resolveMainOwnedRegisteredWorkspace } from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { resolveCurrentMainProvisionedSessionWorktreeBinding, isCurrentMainProvisionedSessionWorktreeBinding } from '../../services/tools/permissions/session-workspace-root-selection'

/** Only the trusted shell selects a target; iframe messages cannot change it. */
export function resolveExtensionWorkbenchTarget(value: unknown): { context: ExtensionWorkbenchContext; assertCurrent: () => void } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('extension_workbench_target_invalid')
  const input = value as Record<string, unknown>
  const id = (item: unknown) => {
    if (item === undefined || item === null) return null
    if (typeof item !== 'string' || !item.trim()) throw new Error('extension_workbench_target_invalid')
    return item
  }
  const sessionId = id(input.sessionId), workspaceId = id(input.workspaceId)
  const sessionIdentity = sessionId ? getSessionSecurityInstanceId(sessionId) : null
  const assertSession = () => {
    if (!sessionId) return
    const session = getSessionById(sessionId)
    if (!sessionIdentity || !session || isSessionTrashedMetadata(session.metadata) || getSessionSecurityInstanceId(sessionId) !== sessionIdentity) throw new Error('extension_workbench_session_unavailable')
  }
  assertSession()
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
  const dependencies = { loadWorkspaces: () => registry.loadWorkspaces() }
  const worktree = sessionId ? resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId) : undefined
  const boundWorktree = worktree?.workspaceId === workspaceId ? worktree : undefined
  const workspace = workspaceId ? boundWorktree ? { path: boundWorktree.canonicalPath } : resolveMainOwnedRegisteredWorkspace(dependencies, { workspaceId }) : null
  const context = Object.freeze({ sessionId, workspaceId, workspacePath: workspace?.path ?? null })
  return { context, assertCurrent: () => {
    assertSession()
    if (boundWorktree) {
      if (!isCurrentMainProvisionedSessionWorktreeBinding({ sessionId, binding: boundWorktree })) throw new Error('extension_workbench_workspace_changed')
    } else if (workspaceId && normalizeFilesystemPathForComparison(resolveMainOwnedRegisteredWorkspace(dependencies, { workspaceId }).path) !== normalizeFilesystemPathForComparison(workspace!.path)) throw new Error('extension_workbench_workspace_changed')
  } }
}
