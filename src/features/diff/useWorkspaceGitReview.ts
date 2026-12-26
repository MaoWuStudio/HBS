// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { WorkspaceGitCommitRequest, WorkspaceGitReviewMutationRequest, WorkspaceGitReviewMutationResult, WorkspaceGitReviewSnapshot, WorkspaceGitSyncAction, WorkspaceGitSyncInput, WorkspaceGitSyncResult, WorkspaceGitSyncState } from '@shared/workspace/workspaceGitReview'
import { isWorkspaceNotAGitRepositoryFailure } from '@shared/workspace/workspaceGitReview'
import { acquireWorkspaceFileWatch } from '@/features/workspace/workspaceFileWatch'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { notifyWorkspaceGitChanged, subscribeWorkspaceGitChanges } from './workspaceGitChanges'

export interface WorkspaceGitReviewPort {
  read(): Promise<WorkspaceGitReviewSnapshot>
  mutate(input: Omit<WorkspaceGitReviewMutationRequest,'folderPath'|'context'>): Promise<WorkspaceGitReviewMutationResult>
  commit(input: Omit<WorkspaceGitCommitRequest,'folderPath'|'context'>): Promise<WorkspaceGitReviewMutationResult>
  push(input: {expectedRevision:string}): Promise<WorkspaceGitReviewMutationResult>
  syncState(): Promise<WorkspaceGitSyncState>
  sync(input: WorkspaceGitSyncInput): Promise<WorkspaceGitSyncResult>
}
export function useWorkspaceGitReview(folderPath: string, context: WorkspaceFileOperationContext | null, visible = true, binding?: {identity:string;port:WorkspaceGitReviewPort}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const [snapshot, setSnapshot] = useState<WorkspaceGitReviewSnapshot | null>(null)
  const [syncState, setSyncState] = useState<WorkspaceGitSyncState | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pushOutcome, setPushOutcome] = useState<WorkspaceGitReviewMutationResult['pushOutcome']>()
  const [notGitRepo, setNotGitRepo] = useState(false)
  const notGitRepoRef = useRef(false)
  notGitRepoRef.current = notGitRepo
  const requestEpoch = useRef(0)
  const mutationBusy = useRef(false)
  const owner = `${folderPath}\0${context?.sessionId ?? ''}\0${binding?.identity ?? ''}`
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const syncRef = useRef(syncState)
  syncRef.current = syncState
  const readSyncState = useCallback(() => binding ? binding.port.syncState() : window.workbench.getWorkspaceGitSyncState({ folderPath, context }), [binding, context, folderPath])

  const refresh = useCallback(async () => {
    if (!folderPath) { setSnapshot(null); setError(null); return }
    if (!binding && !window.workbench?.getWorkspaceGitReview) { setError(uiText('当前环境未连接 Git 工作区服务。')); return }
    const epoch = ++requestEpoch.current
    setLoading(true)
    try {
      const next = await (binding ? binding.port.read() : window.workbench.getWorkspaceGitReview({ folderPath, context }))
      if (epoch === requestEpoch.current && ownerRef.current === owner) {
        const previous = snapshotRef.current
        if (previous && (previous.branch !== next.branch || previous.head !== next.head)) { setPushOutcome(undefined); setNotice(null) }
        snapshotRef.current = next; setSnapshot(next); setError(null); setNotGitRepo(false)
      }
      try {
        const state = await readSyncState()
        if (epoch === requestEpoch.current && ownerRef.current === owner) { syncRef.current = state; setSyncState(state); setSyncError(null) }
      } catch (failure) {
        if (epoch === requestEpoch.current && ownerRef.current === owner) { syncRef.current = null; setSyncState(null); setSyncError(failure instanceof Error ? failure.message : String(failure)) }
      }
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
  }, [binding, context, folderPath, owner, readSyncState])

  useEffect(() => {
    setSnapshot(null); setSyncState(null); setSyncError(null); setNotice(null); setError(null); setNotGitRepo(false); setPushOutcome(undefined)
    return () => { requestEpoch.current += 1 }
  }, [owner])
  useEffect(() => {
    if (!visible) return
    void refresh()
    // Re-probing a folder already known to have no repository on every window focus
    // only repeats a Git call that cannot succeed; a `git init` still arrives through
    // the workspace file watcher below.
    const handleFocus = () => { if (!mutationBusy.current && !notGitRepoRef.current) void refresh() }
    const releaseGit = subscribeWorkspaceGitChanges(folderPath, handleFocus)
    window.addEventListener('focus', handleFocus)
    return () => { releaseGit(); window.removeEventListener('focus', handleFocus) }
  }, [folderPath, refresh, visible])
  useEffect(() => {
    const bridge = window.workbench
    if (!visible || !folderPath || !bridge?.watchWorkspaceFiles || !bridge.onWorkspaceFileChanged) return
    const lease = acquireWorkspaceFileWatch({ bridge, folderPath, context, onChange: () => { if (!mutationBusy.current) void refresh() } })
    void lease.ready.catch((failure) => console.warn('[DiffView] workspace file watcher unavailable:', failure))
    return () => lease.release()
  }, [context, folderPath, refresh, visible])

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
      setPushOutcome(result.pushOutcome)
      setError(result.ok ? null : result.error || uiText('Git 操作未完成。'))
      try {
        const next = 'syncState' in result ? (result as WorkspaceGitSyncResult).syncState : await readSyncState()
        if (ownerRef.current === owner && epoch === requestEpoch.current) { syncRef.current = next; setSyncState(next); setSyncError(null) }
      } catch (failure) {
        if (ownerRef.current === owner && epoch === requestEpoch.current) { syncRef.current = null; setSyncState(null); setSyncError(failure instanceof Error ? failure.message : String(failure)) }
      }
      if (ownerRef.current !== owner || epoch !== requestEpoch.current) return result.ok
      if (result.ok) setNotice(`${success}${result.recoveryIds?.length ? ' ' + uiText('丢弃前的文件已保留在 Files 历史中。') : ''}`)
      else {
        const messages = result.commitHash ? [t('gitSync.commitCreated', { hash: result.commitHash.slice(0, 12) })] : []
        if (result.pushOutcome) messages.push(t(result.pushOutcome.remote === 'succeeded'
          ? result.pushOutcome.localTracking === 'failed' ? 'gitSync.pushedTrackingFailed' : 'gitSync.pushedRefreshFailed'
          : result.pushOutcome.remote === 'partial' ? 'gitSync.pushPartial'
            : result.pushOutcome.remote === 'rejected' ? 'gitSync.pushRejected' : 'gitSync.pushUnknown'))
        else if ('completedAction' in result && result.completedAction) messages.push(t('gitSync.refreshFailedAfterSuccess'))
        setNotice(messages.join('\n') || null)
      }
      return result.ok
    } catch (failure) {
      if (ownerRef.current === owner) {
        await refresh()
        if (ownerRef.current === owner && !isWorkspaceNotAGitRepositoryFailure(failure)) setError(failure instanceof Error ? failure.message : String(failure))
      }
      return false
    } finally { notifyWorkspaceGitChanged(folderPath); mutationBusy.current = false; setBusy(false) }
  }, [folderPath, owner, refresh, readSyncState, t, uiText])

  const mutate = useCallback((action: WorkspaceGitReviewMutationRequest['action'], filePath?: string, hunkId?: string) => perform(
    (current) => binding ? binding.port.mutate({ expectedRevision: current.revision, action, path: filePath, hunkId }) : window.workbench.mutateWorkspaceGitReview({ folderPath, context, expectedRevision: current.revision, action, path: filePath, hunkId }),
    action === 'stage' ? uiText('已采纳并加入暂存区。') : action === 'unstage' ? uiText('已撤销采纳，文件内容保持不变。') : uiText('已丢弃所选未暂存变更。'),
  ), [binding, context, folderPath, perform, uiText])
  const commit = useCallback((input: Pick<WorkspaceGitCommitRequest, 'message' | 'includeUnstaged' | 'push'>) => perform(
    (current) => binding ? binding.port.commit({ expectedRevision: current.revision, ...input }) : window.workbench.commitWorkspaceGitReview({ folderPath, context, expectedRevision: current.revision, ...input }),
    input.push ? uiText('已提交并推送。') : uiText('已创建本地提交。'),
  ), [binding, context, folderPath, perform, uiText])
  const push = useCallback(() => perform(
    (current) => binding ? binding.port.push({ expectedRevision: current.revision }) : window.workbench.pushWorkspaceGitReview({ folderPath, context, expectedRevision: current.revision }),
    uiText('已推送到当前分支配置的远程目标。'),
  ), [binding, context, folderPath, perform, uiText])
  const synchronize = useCallback((input: WorkspaceGitSyncAction) => {
    const state = syncRef.current
    if (!state) return Promise.resolve(false)
    return perform(current => {
      const request = { ...input, expectedRevision: current.revision, expectedSyncRevision: state.revision }
      return binding ? binding.port.sync(request) : window.workbench.synchronizeWorkspaceGit({ folderPath, context, ...request })
    }, t(input.action === 'check-remote' ? 'gitSync.readable' : 'gitSync.done'))
  }, [binding, context, folderPath, perform, t])
  return { snapshot, loading, busy, error, notice, pushOutcome, notGitRepo, refresh, mutate, commit, push, syncState, syncError, synchronize }
}
