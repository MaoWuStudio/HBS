// SPDX-License-Identifier: MPL-2.0
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import {
  resolveMainSessionExecutionDirectory,
  inheritMainSessionExecutionDirectory,
  isMainSessionExecutionDirectory,
} from '../../tools/permissions/session-execution-directory'
import { loadConfig } from '../../config/config-store'
import { currentAgentTaskService } from '../agents/agent-task-service'
import { getSessionMetadata } from '../../persistence/database/app-database'
import {
  resolveMainHbsWorkspaceBinding,
  revalidateMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
} from '../../tools/permissions/main-workspace-binding'
import {
  bindMainProvisionedSessionWorktree,
  resolveCurrentMainProvisionedSessionWorktreeBinding,
  resolveMainHbsSessionWorkspaceBinding,
  resolveMainWorkspaceConfigurationId,
} from '../../tools/permissions/session-workspace-root-selection'

export function resolveHostBoundWorkspaceBinding(
  sessionId: string,
  cwd: string | undefined,
  metadata: Record<string, unknown> | null | undefined,
  ancestors: ReadonlySet<string> = new Set(),
): Readonly<HbsMainWorkspaceBinding> | undefined {
  if (hasSecretaryProfile(metadata) || hasExtensionAgentProfile(metadata)) return resolveMainSessionExecutionDirectory(sessionId)
  if (ancestors.has(sessionId)) throw new Error('agent_task_lineage_cycle')
  const task = currentAgentTaskService()?.documentForChild(sessionId)
  if (task) {
    const parent = resolveHostBoundWorkspaceBinding(task.parentSessionId, undefined, getSessionMetadata(task.parentSessionId), new Set([...ancestors, sessionId]))
    if (!parent) return undefined
    if (!revalidateMainHbsWorkspaceBinding(parent)) throw new Error('agent_task_parent_workspace_changed')
    if (task.isolation === 'worktree') {
      if (isMainSessionExecutionDirectory(parent) || parent.roots.length !== 1
        || getSessionMetadata(task.parentSessionId)?.preferredExecEnvironment === 'remote') {
        throw new Error('agent_task_worktree_requires_single_git_workspace')
      }
      let provisioned = resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)
      if (!provisioned) {
        const saved = (loadConfig().workspaces ?? []).find(entry => entry.kind === 'worktree' && entry.sessionId === sessionId)
        if (saved) provisioned = bindMainProvisionedSessionWorktree({ sessionId, workspace: saved })
      }
      return provisioned
    }
    if (isMainSessionExecutionDirectory(parent)) return inheritMainSessionExecutionDirectory(parent, sessionId)
    if (resolveCurrentMainProvisionedSessionWorktreeBinding(task.parentSessionId) === parent && parent.roots.length === 1) {
      const inheritedWorktree = bindMainProvisionedSessionWorktree({
        sessionId,
        workspace: {
          id: parent.workspaceId,
          name: parent.workspaceId,
          path: parent.roots[0]!.registeredPath,
          branch: '',
          kind: 'worktree',
          baseWorkspaceId: resolveMainWorkspaceConfigurationId(parent) ?? parent.workspaceId,
          sessionId,
        },
      })
      if (!inheritedWorktree) throw new Error('workspace_session_worktree_binding_unavailable')
      return inheritedWorktree
    }
    const delegated = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [], rootSelectorTokens: parent.roots.map(root => root.workspaceId),
      registeredWorkspaces: parent.roots.map(root => ({ id: root.workspaceId, path: root.registeredPath, sessionId })) })
    if (delegated.status !== 'ready') throw new Error(delegated.reasonCode)
    return delegated.binding
  }
  const config = loadConfig()
  return resolveMainHbsSessionWorkspaceBinding({
    sessionId,
    allowSessionDirectory: metadata?.preferredExecEnvironment !== 'remote',
    preferProvisionedSessionWorktree: metadata?.preferredUseWorktree === true
      && metadata?.preferredExecEnvironment !== 'remote',
    legacyRootSelectorToken: metadata?.preferredWorkspaceId,
    workspaceCollectionId: metadata?.preferredWorkspaceCollectionId,
    workspaceCollections: config.workspaceCollections,
    legacyPathSelectors: [
      cwd,
      metadata?.preferredWorkspacePath,
      metadata?.preferredProjectPath,
    ],
    registeredWorkspaces: config.workspaces ?? [],
  })
}
