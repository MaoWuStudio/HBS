// SPDX-License-Identifier: MPL-2.0
import { useWorkbenchStore, type Workspace, type WorkspaceGitStatus } from '@/store'

export async function revalidateOfflineWorkspace(input: {
  workspace: Workspace
  getWorkspaceStatus: ((workspacePath: string) => Promise<WorkspaceGitStatus>) | undefined
  mergeWorkspaceStatus: (workspaceId: string, status: WorkspaceGitStatus) => void
}): Promise<Workspace | null> {
  if (input.workspace.workspaceAvailability !== 'offline') {
    return input.workspace
  }
  if (!input.getWorkspaceStatus) {
    return null
  }

  try {
    const status = await input.getWorkspaceStatus(input.workspace.path)
    if (status.workspaceAvailability === 'offline') {
      return null
    }
    const recoveredStatus: WorkspaceGitStatus = {
      ...status,
      workspaceAvailability: 'available',
      workspaceUnavailableReason: undefined,
    }
    input.mergeWorkspaceStatus(input.workspace.id, recoveredStatus)
    return { ...input.workspace, ...recoveredStatus }
  } catch {
    return null
  }
}

export function revalidateOfflineWorkspaceFromWorkbench(
  workspace: Workspace,
): Promise<Workspace | null> {
  return revalidateOfflineWorkspace({
    workspace,
    getWorkspaceStatus: window.workbench?.getWorkspaceStatus,
    mergeWorkspaceStatus: (workspaceId, status) => {
      useWorkbenchStore.getState().mergeWorkspaceGitStatus(workspaceId, status)
    },
  })
}
