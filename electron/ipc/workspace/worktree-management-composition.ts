// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../services/host/platform-composition'
import path from 'node:path'
import { shell } from 'electron'
import { loadConfig } from '../../services/config/config-store'
import { ensureDefaultLocalSpace } from '../../services/workspace/local-space/local-space'
import { resolveAppStorageBaseDir } from '../../services/persistence/app-storage-paths'
import { getDb } from '../../services/persistence/database/app-database'
import { listSessionWorkspacePathsInDatabase } from '../../services/persistence/database/session-read-model'
import { revokeMainSessionRuntimeAuthority } from '../../services/persistence/session-runtime-authority-lifecycle'
import { getActiveMainSessionOperationOwner, tryAcquireMainSessionOperation, type MainSessionOperationLease } from '../../services/session-operations/main-session-operation-admission'
import { hasNonterminalProviderNeutralCommandTasks } from '../../services/tools/runtime-command/provider-neutral-command-executor'
import { bindMainProvisionedSessionWorktree, resolveCurrentMainProvisionedSessionWorktreeBinding } from '../../services/tools/permissions/session-workspace-root-selection'
import { WorkspaceRegistryService, type WorkspaceEntry } from '../../services/workspace/registry/workspace-registry-service'
import { WorktreeManagementService } from '../../services/workspace/registry/worktree-management-service'
import { WorktreeStateStore } from '../../services/workspace/registry/worktree-state-store'
import { installWorktreeLifecyclePort } from '../../services/workspace/registry/worktree-lifecycle-port'
import { installWorktreeTrashPort } from '../../services/trash/worktree-trash-port'
import type { TerminalWorkbenchService } from '../../services/terminal/terminal-workbench-service'

const { absoluteKey: key } = workspacePlatform
const contains = (root: string, value: string) => { const relative = path.relative(root, value); return relative === '' || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative) }

/** Composition connects the Git owner to session admission and the common trash UI. */
export function installMainWorktreeManagement(input: { terminals: () => TerminalWorkbenchService | undefined; publish: () => void }) {
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: key })
  const relatedSessions = (workspace: WorkspaceEntry): string[] => [...new Set([
    ...(workspace.sessionId ? [workspace.sessionId] : []),
    ...listSessionWorkspacePathsInDatabase(getDb()).filter((session) => {
      const live = resolveCurrentMainProvisionedSessionWorktreeBinding(session.id)
      return [session.preferredWorkspacePath, session.preferredProjectPath, session.workspacePath, session.bindingRootPath, live?.canonicalPath].some((value) => typeof value === 'string' && key(value) === key(workspace.path))
    }).map((session) => session.id),
  ])]
  const busy = (workspace: WorkspaceEntry) => input.terminals()?.getState().sessions.some((terminal) => terminal.status !== 'exited' && contains(workspace.path, terminal.cwd)) === true
    || relatedSessions(workspace).some((sessionId) => getActiveMainSessionOperationOwner(sessionId) !== null || hasNonterminalProviderNeutralCommandTasks({ sessionId, workspacePath: workspace.path }))
  const service = new WorktreeManagementService({
    store: new WorktreeStateStore(),
    defaultRoot: () => path.join(ensureDefaultLocalSpace({ config: loadConfig().localSpace }).paths.workspacesPath, '.hongbaoshu-worktrees'),
    snapshotRoot: () => path.join(resolveAppStorageBaseDir(), 'worktree-snapshots'),
    loadWorkspaces: () => registry.loadWorkspaces(),
    getStatus: (directory) => registry.getStatus(directory),
    openConfiguration: async (filename) => { const error = await shell.openPath(filename); if (error) throw new Error(error) },
    workspaceBusy: busy,
    acquireWorkspaceLease: (workspace) => {
      const leases: MainSessionOperationLease[] = []
      try {
        for (const sessionId of relatedSessions(workspace).sort()) {
          const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
          if (!admission.ok) throw new Error('该工作树仍有会话在运行，请先停止相关任务。')
          leases.push(admission.lease)
        }
      } catch (failure) { for (const lease of leases.reverse()) lease.release(); throw failure }
      return () => { for (const lease of leases.reverse()) lease.release() }
    },
    publishWorkspace: (workspace) => {
      const entries = registry.loadWorkspaces(), existing = entries.find((entry) => entry.id === workspace.id || key(entry.path) === key(workspace.path))
      registry.saveWorkspaces([...entries.filter((entry) => entry !== existing), { ...existing, ...workspace }])
      if (workspace.sessionId && !bindMainProvisionedSessionWorktree({ sessionId: workspace.sessionId, workspace })) throw new Error('workspace_session_worktree_binding_unavailable')
      input.publish()
    },
    removeWorkspace: (workspace) => {
      registry.saveWorkspaces(registry.loadWorkspaces().filter((entry) => key(entry.path) !== key(workspace.path)))
      input.publish()
    },
    retireWorkspace: (workspace) => { for (const sessionId of relatedSessions(workspace)) revokeMainSessionRuntimeAuthority(sessionId, 'worktree_removed') },
  })
  installWorktreeLifecyclePort(service)
  installWorktreeTrashPort({ list: (request) => service.listTrash(request), restore: (id) => service.restore(id), delete: (id) => service.deleteSnapshot(id) })
  return service
}
