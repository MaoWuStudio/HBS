// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExtensionAppDocument } from '@shared/extensions/extensionContracts'
import type { HbsGitReviewMethods } from '@hongbaoshu/frontend-api/plugin'
import { useWorkspaceGitReview } from '@/features/diff/useWorkspaceGitReview'
import { useGitPopover, type GitPopoverAnchor } from '@/features/diff/useGitPopover'
import { useWorkbenchStore } from '@/store'
import { openWorkspaceSourceEditor } from '@/features/files/fileEditorNavigation'

/** A trusted popup consumer of one installed frame's public Git capability. */
export function useExtensionGitPopover(document: ExtensionAppDocument, readEpoch: () => number | null) {
  const [visible, setVisible] = useState(false)
  const current = useRef(readEpoch); current.current = readEpoch
  const scope = document.workbenchContext
  const workspacePath = scope?.workspacePath ?? ''
  const context = useMemo(() => scope?.workspaceId ? {
    workspaceId: scope.workspaceId, workspaceRoot: workspacePath,
    ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), actor: 'user' as const, source: 'diff-view' as const,
  } : null, [scope?.workspaceId, scope?.sessionId, workspacePath])
  const target = useMemo(() => ({ extensionId: document.extensionId, appId: document.appId, documentUrl: document.url }), [document.extensionId, document.appId, document.url])
  const request = useCallback(async <M extends keyof HbsGitReviewMethods>(method: M, input: HbsGitReviewMethods[M]['input']): Promise<HbsGitReviewMethods[M]['output']> => {
    const epoch = current.current()
    if (epoch === null) throw new Error('extension_git_frame_expired')
    const result = await window.workbench.extensionsWorkbenchRequest({ ...target, capability: 'gitReviewV1', request: { method, input } })
    if (current.current() !== epoch) throw new Error('extension_git_frame_expired')
    if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
    return result.value as HbsGitReviewMethods[M]['output']
  }, [target])
  const binding = useMemo(() => ({ identity: document.url, port: {
    read: () => request('read', {}),
    mutate: (input: HbsGitReviewMethods['mutate']['input']) => request('mutate', input),
    commit: (input: HbsGitReviewMethods['commit']['input']) => request('commit', input),
    push: (input: HbsGitReviewMethods['push']['input']) => request('push', input),
    syncState: () => request('syncState', {}),
    sync: (input: HbsGitReviewMethods['sync']['input']) => request('sync', input),
  } }), [document.url, request])
  const review = useWorkspaceGitReview(workspacePath, context, visible, binding)
  const port = useMemo(() => ({
    branches: () => request('branches', {}),
    openFile: async (path: string) => { const source = await request('resolveFile', { path }); return openWorkspaceSourceEditor({ workspacePath: source.workspacePath, relativePath: source.path }) },
    switchBranch: (branch: string, create: boolean) => request(create ? 'createBranch' : 'switchBranch', { branch }),
    branchChanged: (branch: string) => {
      const state = useWorkbenchStore.getState()
      state.setWorkspaces(state.workspaces.map(workspace => workspace.id === scope?.workspaceId ? { ...workspace, branch } : workspace))
      if (state.currentWorkspace?.id === scope?.workspaceId) state.setCurrentWorkspace({ ...state.currentWorkspace!, branch })
    },
    notify: (message: string) => { useWorkbenchStore.getState().addToast({ type: 'info', message }) },
  }), [request, scope?.workspaceId])
  const popup = useGitPopover({ review, workspacePath, onOpenChange: setVisible, port, readOnly: document.capabilities?.gitReviewV1 !== 'read-write' })
  const { close } = popup
  useEffect(() => { close(); return () => close() }, [document.url, close])
  const open = useCallback((anchor?: GitPopoverAnchor) => {
    if (current.current() === null || !document.capabilities?.gitReviewV1 || !workspacePath) throw new Error('extension_git_capability_unavailable')
    popup.open(anchor)
  }, [document.capabilities?.gitReviewV1, workspacePath, popup.open])
  return { open, close, popup: popup.popup }
}
