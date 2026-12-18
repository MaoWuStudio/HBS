// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import { useWorkbenchStore } from '@/store'
import { useGitPopover } from '@/features/diff/useGitPopover'
import type { useWorkspaceGitReview } from '@/features/diff/useWorkspaceGitReview'
import { openWorkspaceSourceEditor } from '@/features/files/fileEditorNavigation'

/** Shared Files/toolbar consumer of the Git popup. Installed apps bind their own port. */
export function useWorkbenchGitPopover({ review,workspacePath,onOpenChange }:{review:ReturnType<typeof useWorkspaceGitReview>;workspacePath:string;onOpenChange?:(open:boolean)=>void}) {
  const port=useMemo(()=>({
    branches:()=>window.workbench.getWorkspaceBranches(workspacePath),
    openFile:(relativePath:string)=>openWorkspaceSourceEditor({workspacePath,relativePath}),
    switchBranch:(branch:string,create:boolean)=>create ? window.workbench.createWorkspaceBranch({folderPath:workspacePath,branch}) : window.workbench.switchWorkspaceBranch(workspacePath,branch),
    branchChanged:(branch:string)=>{const state=useWorkbenchStore.getState();state.setWorkspaces(state.workspaces.map(workspace=>workspace.path===workspacePath?{...workspace,branch}:workspace));if(state.currentWorkspace?.path===workspacePath)state.setCurrentWorkspace({...state.currentWorkspace,branch})},
    notify:(message:string)=>{useWorkbenchStore.getState().addToast({type:'info',message})},
  }),[workspacePath])
  return useGitPopover({review,workspacePath,onOpenChange,port})
}
