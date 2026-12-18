// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { WorkspaceGitReviewSnapshot, WorkspaceGitSummary } from '@shared/workspace/workspaceGitReview'
import { isWorkspaceNotAGitRepositoryFailure } from '@shared/workspace/workspaceGitReview'
import { acquireWorkspaceFileWatch } from '@/features/workspace/workspaceFileWatch'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'
import { subscribeWorkspaceGitChanges } from './workspaceGitChanges'
import { usePublishGitObservation } from '@/features/extensions/extensionTelemetryObservations'

/** The shell needs names/status only; complete file contents and patches belong to an open review. */
export function useWorkspaceGitSummary(folderPath: string, context: WorkspaceFileOperationContext | null, visible: boolean, fullSnapshot: WorkspaceGitReviewSnapshot | null = null, branchHint?: string) {
  const [value, setValue] = useState<WorkspaceGitSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notGitRepo, setNotGitRepo] = useState(false)
  const epoch = useRef(0)
  const refresh = useCallback(async () => {
    if (!folderPath || !window.workbench?.getWorkspaceGitSummary) return
    const request = ++epoch.current
    try { const next = await window.workbench.getWorkspaceGitSummary({ folderPath, context }); if (request === epoch.current) { setValue(next); setError(null); setNotGitRepo(false) } }
    catch (failure) {
      if (request !== epoch.current) return
      // A workspace that is a plain folder has no counts to show, and saying so is
      // not an error the shell should surface.
      const plainFolder = isWorkspaceNotAGitRepositoryFailure(failure)
      setNotGitRepo(plainFolder)
      setError(plainFolder ? null : failure instanceof Error ? failure.message : String(failure))
    }
  }, [context, folderPath])
  useEffect(() => { setValue(null); setError(null); setNotGitRepo(false); return () => { epoch.current += 1 } }, [context, folderPath])
  // In-app branch changes invalidate the observation even when working files
  // are identical. The stored branch is only a refresh hint, never Git evidence.
  useEffect(() => {
    if (!visible || !folderPath) return
    void refresh()
    const changed = () => { void refresh() }
    const releaseGit = subscribeWorkspaceGitChanges(folderPath, changed)
    // The file watcher excludes .git. Refocus must detect repositories created
    // or removed since the last observation, as well as external branch changes.
    const focus = () => { void refresh() }
    window.addEventListener('focus', focus)
    const bridge: Partial<Window['workbench']> | undefined = window.workbench
    const watch = bridge?.watchWorkspaceFiles && bridge.onWorkspaceFileChanged && bridge.unwatchWorkspaceFiles ? acquireWorkspaceFileWatch({ bridge: bridge as Window['workbench'], folderPath, context, onChange: changed }) : null
    void watch?.ready.catch((failure) => console.warn('[GitSummary] workspace file watcher unavailable:', failure))
    return () => { epoch.current += 1; releaseGit(); window.removeEventListener('focus', focus); watch?.release() }
  }, [branchHint, context, folderPath, refresh, visible])
  useEffect(() => {
    if (visible || !fullSnapshot || normalizePathKey(fullSnapshot.workspacePath) !== normalizePathKey(folderPath)) return
    // Keep the last known counts while an explicit review loads, then retain its confirmed status on close.
    setValue({ workspacePath: fullSnapshot.workspacePath, repositoryPath: fullSnapshot.repositoryPath, branch: fullSnapshot.branch, files: fullSnapshot.files.map(({ path, status, indexStatus, worktreeStatus }) => ({ path, status, indexStatus, worktreeStatus })) })
    setError(null)
  }, [context, folderPath, fullSnapshot, visible])
  const current = value && normalizePathKey(value.workspacePath) === normalizePathKey(folderPath) ? value : null
  usePublishGitObservation(folderPath, !error && !notGitRepo ? current?.files.length : undefined, current?.branch)
  return { value: current, error, notGitRepo }
}
