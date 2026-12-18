// SPDX-License-Identifier: MPL-2.0
import { useCallback, useContext } from 'react'
import { useNavigate } from 'react-router-dom'
import { useWorkbenchStore } from '@/store'
import { resolveFileWorkspace } from '@/features/files/fileWorkspace'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { openChatFileReference, type ChatFileReference } from '../activity/chatRichContent'
import { ChatReferenceWorkspaceContext } from './chatReferenceWorkspace'

export async function probeChatFileReference(workspaceRoot: string, path: string): Promise<'exists' | 'missing' | 'unknown'> {
  if (!window.workbench?.getChatFileMetadata) return 'unknown'
  const workspace = resolveFileWorkspace(useWorkbenchStore.getState(), workspaceRoot)
  const context = buildWorkspaceFileOperationContext({ workspace, workspaceRoot, source: 'files-view', bindSession: false }) ?? undefined
  try { return await window.workbench.getChatFileMetadata({ workspacePath: workspaceRoot, relativePath: path }, context) ? 'exists' : 'missing' }
  catch { return 'unknown' }
}

export function useChatFileOpener() {
  const navigate = useNavigate()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const inheritedWorkspace = useContext(ChatReferenceWorkspaceContext)
  return useCallback(async (input: ChatFileReference, big = false) => {
    const reference = !input.workspacePath && inheritedWorkspace ? { ...input, workspacePath: inheritedWorkspace } : input
    const workspace = resolveFileWorkspace(useWorkbenchStore.getState(), reference.workspacePath)
    if (!workspace?.path) { addToast({ type: 'info', message: '请先选择文件所属的工作区。' }); return }
    await openChatFileReference(reference, {
      probeExists: (path) => probeChatFileReference(workspace.path, path),
      openInWorksurface: (path, focus) => {
        const state = useWorkbenchStore.getState()
        if (!reference.workspacePath && (state.currentWorkspace?.id !== workspace.id || state.currentWorkspace.path !== workspace.path)) return
        if (state.currentWorkspace?.id === workspace.id && state.currentWorkspace.path === workspace.path) state.setSessionFocus({ path, source: 'chat', ...focus })
        state.openWorkbenchSurface('files', { path, ...focus, workspacePath: workspace.path, annotationId: reference.annotationId, ...(big ? { placement: 'expanded' as const } : {}) })
        navigate('/')
      },
      navigateToFiles: () => {},
      notify: (kind) => addToast({ type: 'info', message: kind === 'outside' ? '文件不在当前工作区内。' : `来源已不在当前工作区：${reference.path}` }),
    })
  }, [addToast, inheritedWorkspace, navigate])
}
