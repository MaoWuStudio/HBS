// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { useWorkbenchStore, type Workspace } from '@/store'
import { useWorkspaceGitReview } from '@/features/diff/useWorkspaceGitReview'
import { useWorkspaceGitSummary } from '@/features/diff/useWorkspaceGitSummary'
import { ensureActiveSessionWorkspace } from '@/features/sessions/sessionWorkspace'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { resolveFileWorkspace } from '@/features/files/fileWorkspace'
import { createTurnEditedFilesSelector } from '@/features/chat/attachments/editedFilesProjection'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'
import { useCodeViewWrap } from '@/features/workbench/codeViewWrap'
import { useWorkbenchGitPopover } from './useWorkbenchGitPopover'

/** Shared Files/toolbar Git summary and commit popup; Diff rendering belongs to its package. */
export function useWorkbenchGitModel({
  visible,
  summaryVisible = visible,
  workspaceOverride,
  sessionIdOverride,
}: {
  visible: boolean
  summaryVisible?: boolean
  workspaceOverride?: Workspace | null
  sessionIdOverride?: string | null
}) {
  const hasWorkspaceOverride = workspaceOverride !== undefined
  const requested = useWorkbenchStore(state => state.diffWorksurface)
  const currentWorkspace = useWorkbenchStore(state => state.currentWorkspace)
  const effectiveWorkspace = useWorkbenchStore(resolveActiveSessionExecutionWorkspace)
  const workspaces = useWorkbenchStore(state => state.workspaces)
  const sessionWorktrees = useWorkbenchStore(state => state.sessionWorktrees)
  const storeSessionId = useWorkbenchStore(state => state.currentSessionId)
  const currentSessionId = hasWorkspaceOverride ? (sessionIdOverride ?? null) : storeSessionId
  const sessionTitle = useWorkbenchStore(state => (currentSessionId ? state.sessions.find(session => session.id === currentSessionId)?.title : undefined))
  const selectEdits = useMemo(() => {
    const project = createTurnEditedFilesSelector()
    return (state: ReturnType<typeof useWorkbenchStore.getState>) => project(state.messages)
  }, [])
  const editsByTurn = useWorkbenchStore(selectEdits)
  const sessionFocus = useWorkbenchStore(state => state.sessionFocus)
  const codeWrap = useCodeViewWrap()
  const activeWorkspace = hasWorkspaceOverride
    ? workspaceOverride
    : requested.workspacePath
      ? resolveFileWorkspace({ currentWorkspace, workspaces, sessionWorktrees }, requested.workspacePath)
      : effectiveWorkspace ?? currentWorkspace
  const workspacePath = activeWorkspace?.path ?? ''
  const context = useMemo(() => buildWorkspaceFileOperationContext({
    workspace: activeWorkspace, workspaceRoot: workspacePath, source: 'diff-view',
    sessionId: activeWorkspace?.kind === 'worktree' ? activeWorkspace.sessionId : currentSessionId,
    bindSession: hasWorkspaceOverride
      ? Boolean(currentSessionId && workspacePath)
      : Boolean(effectiveWorkspace?.path && normalizePathKey(workspacePath) === normalizePathKey(effectiveWorkspace.path)),
  }), [activeWorkspace?.id, activeWorkspace?.kind, activeWorkspace?.sessionId, currentSessionId, effectiveWorkspace?.path, hasWorkspaceOverride, workspacePath])
  const [gitPopoverOpen, setGitPopoverOpen] = useState(false)
  const review = useWorkspaceGitReview(workspacePath, context, gitPopoverOpen)
  const snapshot = review.snapshot && normalizePathKey(review.snapshot.workspacePath) === normalizePathKey(workspacePath) ? review.snapshot : null
  const summary = useWorkspaceGitSummary(workspacePath, context, summaryVisible && !gitPopoverOpen, gitPopoverOpen ? snapshot : null)
  const gitPopover = useWorkbenchGitPopover({ review, workspacePath, onOpenChange: setGitPopoverOpen })
  const gitFiles = gitPopoverOpen && snapshot ? snapshot.files : summary.value?.files ?? []
  const observed = useRef({ value: summary.value, snapshot, token: 0 })
  if (observed.current.value !== summary.value || observed.current.snapshot !== snapshot) observed.current = { value: summary.value, snapshot, token: observed.current.token + 1 }
  const editedFiles = useMemo(() => {
    if (hasWorkspaceOverride) return []
    const latest = new Map<string, { path: string; messageId: string; toolName?: string }>()
    for (const [messageId, files] of editsByTurn) for (const file of files) {
      if (!file.workspacePath || normalizePathKey(file.workspacePath) === normalizePathKey(workspacePath)) latest.set(normalizePathKey(file.path), { path: file.path, messageId, ...(file.toolName ? { toolName: file.toolName } : {}) })
    }
    return [...latest.values()]
  }, [editsByTurn, hasWorkspaceOverride, workspacePath])
  useEffect(() => {
    if (hasWorkspaceOverride) return
    const state = useWorkbenchStore.getState()
    if (visible && !requested.workspacePath && currentSessionId && state.currentWorkspace?.path && state.useWorktree && state.execEnvironment === 'local') {
      void ensureActiveSessionWorkspace().catch(failure => state.addToast({ type: 'warning', message: String(failure) }))
    }
  }, [currentSessionId, hasWorkspaceOverride, requested.workspacePath, visible])
  return { review, activeWorkspace, context, workspacePath, gitWorkspacePath: workspacePath, gitFiles, diffCount: gitFiles.length,
    summaryError: summary.error, openGitPopover: gitPopover.open, gitPopover: gitPopover.popup,
    appContext: { ...(hasWorkspaceOverride ? { selectedPath: null } : requested), workspacePath, workspaceName: activeWorkspace?.name, sessionId: currentSessionId, sessionTitle, sessionFocus: hasWorkspaceOverride ? undefined : sessionFocus, editedFiles, codeWrap,
      focusSessionOnFileSelect: !hasWorkspaceOverride && !requested.workspacePath, refreshToken: observed.current.token } }
}
