// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_LOCAL_WORKSPACE_ID } from '@shared/workspace/workspaceConstants'
import type {
  RunPosture,
  SessionWorkContext,
  WorkspaceBinding,
} from '@shared/workspace/workContext'
import type { WorkspaceEntry } from './workspace-registry-service'

/** Resolve stable workspace identity without materializing filesystem access. */
export function resolveWorkspaceWorkContext(
  workspace: WorkspaceEntry,
  options?: { runPosture?: RunPosture },
): SessionWorkContext {
  const workspaceBinding: WorkspaceBinding = {
    workspaceId: workspace.id,
    kind: workspace.id === DEFAULT_LOCAL_WORKSPACE_ID
      ? 'default-workspace'
      : 'external-folder',
    name: workspace.name,
    rootPath: workspace.path,
    localSpaceId: 'local-default',
  }

  return {
    localSpace: {
      id: 'local-default',
      kind: 'default-local-space',
      name: 'HongBaoShu Local Space',
    },
    workspaceBinding,
    projectRef: {
      projectId: `workspace:${workspace.id}`,
      kind: 'user-project',
      name: workspace.name,
      rootPath: workspace.path,
      workspaceId: workspace.id,
    },
    runPosture: options?.runPosture ?? 'normal-task',
  }
}
