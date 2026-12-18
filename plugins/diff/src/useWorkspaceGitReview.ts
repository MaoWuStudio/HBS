// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceGitCommitRequest, WorkspaceGitReviewMutationRequest, WorkspaceGitReviewMutationResult, WorkspaceGitReviewSnapshot } from '@hongbaoshu/frontend-api/plugin'
const isWorkspaceNotAGitRepositoryFailure=(failure:unknown) => String(failure).includes('workspace_not_a_git_repository')
import { useDiffEnvironment } from './environment'

export function useWorkspaceGitReview(visible = true) {
  const {client,context:appContext}=useDiffEnvironment()
  const folderPath=appContext.workspacePath ?? ''


  const [snapshot, setSnapshot] = useState<WorkspaceGitReviewSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [notGitRepo, setNotGitRepo] = useState(false)
  const notGitRepoRef = useRef(false)
  notGitRepoRef.current = notGitRepo
  const requestEpoch = useRef(0)
  const mutationBusy = useRef(false)
  const owner = `${folderPath}\0${appContext.sessionId ?? ''}`
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot

  const refresh = useCallback(async () => {
    if (!folderPath) { setSnapshot(null); setError(null); return }
    const epoch = ++requestEpoch.current
    setLoading(true)
    try {
      const next = await client.request('read', {})
      if (epoch === requestEpoch.current && ownerRef.current === owner) { snapshotRef.current = next; setSnapshot(next); setError(null); setNotGitRepo(false) }
    } catch (failure) {
      if (epoch === requestEpoch.current && ownerRef.current === owner) {
        // Using a plain folder as a workspace is supported, so this is a state the
        // surface renders — not a failure worth raising to the user as an error.
        const plainFolder = isWorkspaceNotAGitRepositoryFailure(failure)
        setNotGitRepo(plainFolder)
        if (plainFolder) { snapshotRef.current = null; setSnapshot(null) }
        setError(plainFolder ? null : failure instanceof Error ? failure.message : String(failure))
      }
    }
    finally { if (epoch === requestEpoch.current) setLoading(false) }
  }, [client, folderPath, owner])

  useEffect(() => {
    setSnapshot(null); setNotice(null); setError(null); setNotGitRepo(false)
    return () => { requestEpoch.current += 1 }
  }, [owner])
  useEffect(() => {
    if (!visible) return
    // Re-probing a folder already known to have no repository on every window focus
    // only repeats a Git call that cannot succeed; a `git init` still arrives through
    // the workspace file watcher below.
    const handleFocus = () => { if (!mutationBusy.current && !notGitRepoRef.current) void refresh() }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [refresh, visible])
  useEffect(() => { if (visible && !mutationBusy.current) void refresh() }, [appContext.refreshToken, visible, refresh])


  const perform = useCallback(async (operation: (current: WorkspaceGitReviewSnapshot) => Promise<WorkspaceGitReviewMutationResult>, success: string) => {
    const current = snapshotRef.current
    if (!current || current.workspacePath !== folderPath || mutationBusy.current) return false
    mutationBusy.current = true
    setBusy(true); setLoading(false); setError(null); setNotice(null)
    const epoch = ++requestEpoch.current
    try {
      const result = await operation(current)
      if (ownerRef.current !== owner || epoch !== requestEpoch.current) return result.ok
      snapshotRef.current = result.snapshot
      setSnapshot(result.snapshot)
      setError(result.ok ? null : result.error || 'Git 操作未完成。')
      if (result.ok) setNotice(`${success}${result.recoveryIds?.length ? ' 丢弃前的文件已保留在 Files 历史中。' : ''}`)
      else if (result.commitHash) setNotice(`本地提交 ${result.commitHash.slice(0, 12)} 已创建。`)
      return result.ok
    } catch (failure) {
      if (ownerRef.current === owner) {
        await refresh()
        if (ownerRef.current === owner && !isWorkspaceNotAGitRepositoryFailure(failure)) setError(failure instanceof Error ? failure.message : String(failure))
      }
      return false
    } finally { mutationBusy.current = false; setBusy(false) }
  }, [folderPath, owner, refresh])

  const mutate = useCallback((action: WorkspaceGitReviewMutationRequest['action'], filePath?: string, hunkId?: string) => perform(
    (current) => client.request('mutate', { expectedRevision: current.revision, action, path: filePath, hunkId }),
    action === 'stage' ? '已采纳并加入暂存区。' : action === 'unstage' ? '已撤销采纳，文件内容保持不变。' : '已丢弃所选未暂存变更。',
  ), [client, perform])
  const commit = useCallback((input: Pick<WorkspaceGitCommitRequest, 'message' | 'includeUnstaged' | 'push'>) => perform(
    (current) => client.request('commit', { expectedRevision: current.revision, ...input }),
    input.push ? '已提交并推送。' : '已创建本地提交。',
  ), [client, perform])
  const push = useCallback(() => perform(
    (current) => client.request('push', { expectedRevision: current.revision }),
    '已推送到当前分支配置的远程目标。',
  ), [client, perform])
  return { snapshot, loading, busy, error, notice, notGitRepo, refresh, mutate, commit, push }
}
