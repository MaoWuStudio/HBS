// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useState } from 'react'
import type { WorkspaceGitOperation } from '@shared/workspace/workspaceGitReview'
import { useI18n } from '@/i18n/I18nProvider'
import type { useWorkspaceGitReview } from './useWorkspaceGitReview'
import './WorkspaceGitSyncPanel.css'

const operationLabels = {
  merge: 'gitSync.mergeActive', rebase: 'gitSync.rebaseActive', 'cherry-pick': 'gitSync.cherryPickActive',
  revert: 'gitSync.revertActive', am: 'gitSync.amActive',
} as const satisfies Record<WorkspaceGitOperation, string>

export function WorkspaceGitSyncPanel({ review, readOnly, branchBusy, openFile }: {
  review: ReturnType<typeof useWorkspaceGitReview>
  readOnly: boolean
  branchBusy: boolean
  openFile: (path: string) => Promise<boolean>
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [selection, setSelection] = useState('')
  const [strategy, setStrategy] = useState<'configured' | 'merge' | 'rebase' | 'ff-only'>('configured')
  const [adding, setAdding] = useState(false)
  const [remoteDraft, setRemoteDraft] = useState('origin')
  const [url, setUrl] = useState('')
  const [confirmAbort, setConfirmAbort] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const state = review.syncState
  const busy = review.busy || review.loading || branchBusy
  const locked = readOnly || busy
  const remote = state?.remotes.find(item => item.name === selection)
    ?? state?.remotes.find(item => state.upstream?.startsWith(`${item.name}/`))
    ?? state?.remotes.find(item => item.name === 'origin') ?? state?.remotes[0]
  const conflictCount = (state?.conflicts.length ?? 0) + (state?.outsideWorkspaceConflicts ?? 0)
  useEffect(() => { if (conflictCount || state?.operation || review.syncError || review.pushOutcome && review.pushOutcome.localTracking !== 'ok') setExpanded(true) }, [conflictCount, state?.operation, review.syncError, review.pushOutcome])
  useEffect(() => { setConfirmAbort(false) }, [state?.revision])
  const open = async (path: string) => {
    setFileError(null)
    try { if (!await openFile(path)) return }
    catch (failure) { setFileError(failure instanceof Error ? failure.message : t('gitSync.openFailed')) }
  }
  return <details className="workspace-git-sync" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) event.stopPropagation() }}>
    <summary><svg className="workspace-git-sync-chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg><span className="workspace-git-sync-title">{state?.operation ? t(operationLabels[state.operation]) : t('gitSync.title')}</span>{conflictCount > 0 && <span className="workspace-git-sync-count">{t('gitSync.conflicts', { count: conflictCount })}</span>}</summary>
    <div className="workspace-git-sync-body">
      {review.syncError && <p role="alert">{review.syncError}</p>}
      {!state ? <button type="button" disabled={busy} onClick={() => { void review.refresh() }}>{busy ? t('gitSync.loading') : t('gitSync.refresh')}</button> : <>
        <div className="workspace-git-sync-row">
          <span className="workspace-git-sync-label">{t('gitSync.upstream')}</span>
          <span className="workspace-git-sync-value" title={state.upstream ?? undefined}>{state.upstream || t('gitSync.noUpstream')}</span>
          <button type="button" disabled={busy} onClick={() => { void review.refresh() }}>{t('gitSync.refresh')}</button>
        </div>
        {state.ahead !== null && state.behind !== null && <p className="workspace-git-sync-note" title={t('gitSync.cached')}>{t('gitSync.counts', { ahead: state.ahead, behind: state.behind })}</p>}
        {state.upstream && <div className="workspace-git-sync-row">
          <label className="workspace-git-sync-field"><span className="workspace-git-sync-label">{t('gitSync.strategy')}</span><ThemedSelect aria-label={t('gitSync.strategy')} value={strategy} disabled={locked || Boolean(state.operation)} onChange={event => setStrategy(event.currentTarget.value as typeof strategy)}>
            <option value="configured">{t('gitSync.configured')}</option><option value="merge">{t('gitSync.merge')}</option><option value="rebase">{t('gitSync.rebase')}</option><option value="ff-only">{t('gitSync.ffOnly')}</option>
          </ThemedSelect></label>
          <button type="button" disabled={locked || Boolean(state.operation)} onClick={() => { void review.synchronize({ action: 'pull', strategy }) }}>{t('gitSync.pull')}</button>
        </div>}
        {remote ? <>
          <label className="workspace-git-sync-field"><span className="workspace-git-sync-label">{t('gitSync.remote')}</span><ThemedSelect value={remote.name} disabled={busy} onChange={event => setSelection(event.currentTarget.value)}>{state.remotes.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}</ThemedSelect></label>
          <div className="workspace-git-sync-actions">
            <button type="button" disabled={locked} onClick={() => { void review.synchronize({ action: 'fetch', remote: remote.name }) }}>{t('gitSync.fetch')}</button>
            <button type="button" disabled={busy} onClick={() => { void review.synchronize({ action: 'check-remote', remote: remote.name }) }}>{t('gitSync.check')}</button>
            {!state.upstream && state.branch && <button type="button" disabled={locked} onClick={() => { void review.synchronize({ action: 'publish', remote: remote.name }) }}>{t('gitSync.publish')}</button>}
            {state.branch && (!state.upstream || review.pushOutcome?.localTracking === 'failed') && <button type="button" disabled={locked} data-hbs-tooltip={t('gitSync.setUpstreamHint')} aria-description={t('gitSync.setUpstreamHint')} onClick={() => { void review.synchronize({ action: 'set-upstream', remote: remote.name }) }}>{t(review.pushOutcome?.localTracking === 'failed' ? 'gitSync.repairTracking' : 'gitSync.setUpstream')}</button>}
          </div>
          <details className="workspace-git-sync-connection"><summary><svg className="workspace-git-sync-chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>{t('gitSync.details')}</summary><p>{t('gitSync.credentials')}</p>{(['fetchUrls', 'pushUrls'] as const).map(kind => <p key={kind}><span>{t(kind === 'fetchUrls' ? 'gitSync.fetchUrl' : 'gitSync.pushUrl')}</span> {remote[kind].join('\n')}</p>)}</details>
        </> : <p>{t('gitSync.noRemote')}</p>}
        {!adding ? <button type="button" className="workspace-git-sync-add" disabled={locked} onClick={() => setAdding(true)}>{t('gitSync.add')}</button> : <form onSubmit={event => { event.preventDefault(); void review.synchronize({ action: 'add-remote', remote: remoteDraft, url }).then(ok => { if (ok) { setAdding(false); setUrl(''); setSelection(remoteDraft) } }) }}>
          <label>{t('gitSync.name')}<input value={remoteDraft} disabled={locked} onChange={event => setRemoteDraft(event.currentTarget.value)} required /></label>
          <label>{t('gitSync.url')}<input value={url} disabled={locked} onChange={event => setUrl(event.currentTarget.value)} required spellCheck={false} /></label>
          <div className="workspace-git-sync-actions"><button type="submit" disabled={locked || !remoteDraft.trim() || !url.trim()}>{t('gitSync.save')}</button><button type="button" disabled={busy} onClick={() => setAdding(false)}>{t('gitSync.cancel')}</button></div>
        </form>}
        {state.conflicts.length > 0 && <div className="workspace-git-sync-conflict-section"><p className="workspace-git-sync-note">{t('gitSync.resolveHint')}</p><ul className="workspace-git-sync-conflicts">{state.conflicts.map(file => <li key={file}><button type="button" className="workspace-git-sync-file" title={file} disabled={busy} onClick={() => { void open(file) }}>{file}</button><button type="button" disabled={locked} onClick={() => { void review.mutate('stage', file) }}>{t('gitSync.resolve')}</button></li>)}</ul></div>}
        {state.outsideWorkspaceConflicts > 0 && <p>{t('gitSync.outsideConflicts', { count: state.outsideWorkspaceConflicts })}</p>}
        {fileError && <p role="alert">{fileError}</p>}
        {state.operation && <div className="workspace-git-sync-actions"><button type="button" disabled={locked || conflictCount > 0} onClick={() => { void review.synchronize({ action: 'continue' }) }}>{t('gitSync.continue')}</button><button type="button" disabled={locked} onClick={() => setConfirmAbort(true)}>{t('gitSync.abort')}</button></div>}
        {confirmAbort && <div role="group" aria-label={t('gitSync.abort')}><p>{t('gitSync.abortWarning')}</p><div className="workspace-git-sync-actions"><button type="button" disabled={locked} onClick={() => { void review.synchronize({ action: 'abort' }) }}>{t('gitSync.confirmAbort')}</button><button type="button" onClick={() => setConfirmAbort(false)}>{t('gitSync.cancel')}</button></div></div>}
      </>}
    </div>
  </details>
}
