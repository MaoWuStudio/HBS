// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { BrowserLibraryRequest, BrowserLibraryState } from '@shared/browser/browserLibrary'
import type { HbsBrowserPreferences } from '@hongbaoshu/frontend-api/plugin'
import { showBrowserPage } from './browserPresentationState'
import { acceptBrowserPageState } from './browserPageState'
import { useBrowserServiceText } from './useBrowserServiceText'

const HISTORY_RENDER_BATCH = 120

export function BrowserLibrarySettings({ view, preferences, onPreferences }: { view: string; preferences: HbsBrowserPreferences | null; onPreferences: (value: HbsBrowserPreferences) => void }) {
  const t = useBrowserServiceText(), navigate = useNavigate()
  const [state, setState] = useState<BrowserLibraryState | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [query, setQuery] = useState('')
  const [visibleHistoryCount, setVisibleHistoryCount] = useState(HISTORY_RENDER_BATCH)
  const [confirm, setConfirm] = useState<'clear-history' | 'clear-downloads' | null>(null), sequence = useRef(0)
  const loadMoreRef = useRef<HTMLButtonElement>(null)
  const includeHistory = view === 'history'
  const refresh = useCallback(async () => {
    const request = ++sequence.current
    const next = await window.workbench.browserWorkbenchLibraryRequest(includeHistory ? { action: 'list' } : { action: 'list', includeHistory: false })
    if (request === sequence.current) setState(next)
  }, [includeHistory])
  useEffect(() => {
    let active = true
    const read = () => { void refresh().catch(error => { if (active) setError(String(error)) }) }
    read(); const stop = window.workbench.onBrowserWorkbenchLibraryChanged(read)
    return () => { active = false; sequence.current++; stop() }
  }, [refresh])
  useEffect(() => { setQuery(''); setConfirm(null); setError(''); setVisibleHistoryCount(HISTORY_RENDER_BATCH) }, [view])
  useEffect(() => { setVisibleHistoryCount(HISTORY_RENDER_BATCH) }, [query])
  const run = async (input: BrowserLibraryRequest) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const next = await window.workbench.browserWorkbenchLibraryRequest(input)
      setState(next)
      if (input.action === 'choose-directory' && preferences) {
        onPreferences({ ...preferences, downloadDirectory: next.downloadDirectory })
        void window.workbench.browserWorkbenchGetPreferences().then(onPreferences).catch(() => undefined)
      }
      setConfirm(null)
    }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  const saveAsk = async () => {
    if (!preferences || busy) return
    setBusy(true); setError('')
    try { onPreferences(await window.workbench.browserWorkbenchSetPreferences({ askBeforeDownload: !preferences.askBeforeDownload })) }
    catch (error) { setError(String(error)) } finally { setBusy(false) }
  }
  const reopen = async (url: string) => {
    setError('')
    try {
      let next = await window.workbench.browserWorkbenchCreateTab(url.startsWith('file:') ? {} : { url })
      if (url.startsWith('file:') && next.activeTabId) next = await window.workbench.browserWorkbenchOpen({ tabId: next.activeTabId, url })
      acceptBrowserPageState(next)
      if (next.activeTabId) { await showBrowserPage({ engine: 'embedded', tabId: next.activeTabId }); navigate('/chat') }
    } catch (error) { setError(String(error)) }
  }
  const history = view === 'history', downloads = view === 'downloads'
  const issue = history ? state?.issues?.history : view === 'general' || downloads ? state?.issues?.downloads : undefined
  const lowerQuery = query.toLocaleLowerCase()
  const filteredHistory = useMemo(
    () => history
      ? (state?.history.filter(row => `${row.title} ${row.url}`.toLocaleLowerCase().includes(lowerQuery)) ?? [])
      : [],
    [history, lowerQuery, state?.history],
  )
  const renderedHistory = filteredHistory.slice(0, visibleHistoryCount)
  const remainingHistory = Math.max(0, filteredHistory.length - renderedHistory.length)
  useEffect(() => {
    const target = loadMoreRef.current
    if (!history || remainingHistory <= 0 || !target || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisibleHistoryCount(count => count + HISTORY_RENDER_BATCH)
      }
    }, { rootMargin: '200px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [history, remainingHistory])
  const filteredDownloads = useMemo(
    () => downloads
      ? (state?.downloads.filter(row => `${row.safeFileName} ${row.originalFileName} ${row.sourceDomain ?? ''}`.toLocaleLowerCase().includes(lowerQuery)) ?? [])
      : [],
    [downloads, lowerQuery, state?.downloads],
  )
  return <>
    {view === 'general' && preferences && <div className="hbs-browser-group"><div className="hbs-browser-group-head"><span className="hbs-browser-group-title">{t('下载')}</span></div><div className="hbs-browser-settings-list">
      <div className="hbs-browser-settings-row"><div><strong>{t('下载位置')}</strong><small>{state?.downloadDirectory ?? preferences.downloadDirectory ?? t('系统下载文件夹')}</small></div><button type="button" className="hbs-browser-outline-btn" disabled={busy} onClick={() => { void run({ action: 'choose-directory' }) }}>{t('更改')}</button></div>
      <div className="hbs-browser-settings-row"><div><strong>{t('下载前询问保存位置')}</strong></div><button type="button" role="switch" aria-label={t('下载前询问保存位置')} aria-checked={preferences.askBeforeDownload === true} disabled={busy} className="hbs-browser-switch" onClick={() => { void saveAsk() }} /></div>
    </div></div>}
    {(history || downloads) && <>
      <div role="search" className="hbs-browser-settings-bar">
        <SearchField spellCheck={false} autoCorrect="off" autoCapitalize="none" aria-label={t(history ? '搜索浏览历史' : '搜索下载记录')} placeholder={t(history ? '搜索网页或网址' : '搜索文件名或来源')} value={query} onValueChange={setQuery} />
        <button type="button" className="hbs-browser-outline-btn" disabled={busy || !(history ? state?.history.length : state?.downloads.some(row => row.state !== 'in_progress' && !row.canResume))} onClick={() => setConfirm(history ? 'clear-history' : 'clear-downloads')}>{t('清空记录')}</button>
      </div>
      {confirm && <div className="hbs-browser-library-confirm" role="group" aria-label={t('清空记录')}><p>{t(history ? '将清空浏览历史，此操作无法撤销。' : '将清除已结束的下载记录，保留下载文件和正在进行的下载。')}</p><button type="button" disabled={busy} onClick={() => setConfirm(null)}>{t('取消')}</button><button type="button" disabled={busy} onClick={() => { void run({ action: confirm }) }}>{t('清空记录')}</button></div>}
      <div className="hbs-browser-settings-list">
        {history ? <>
          {renderedHistory.map(row => <div className="hbs-browser-settings-row" key={row.id}><div><button type="button" className="hbs-browser-history-link" onClick={() => { void reopen(row.url) }}><strong>{row.title || row.url}</strong></button><small>{row.url}</small><small>{new Date(row.visitedAt).toLocaleString()}</small></div><button type="button" disabled={busy} aria-label={`${t('删除记录')} ${row.title || row.url}`} onClick={() => { void run({ action: 'remove-history', id: row.id }) }}>{t('删除')}</button></div>)}
          {remainingHistory > 0 && <div className="hbs-browser-settings-row"><button ref={loadMoreRef} type="button" className="hbs-browser-outline-btn" onClick={() => setVisibleHistoryCount(count => count + HISTORY_RENDER_BATCH)}>{t('显示更多（还有 {{count}} 条）', { count: remainingHistory })}</button></div>}
        </>
          : filteredDownloads.map(row => <div className="hbs-browser-settings-row" key={row.id}>
            <div><strong title={row.originalFileName}>{row.safeFileName}</strong><small>{t(row.paused ? '已暂停' : ({ in_progress: '下载中', completed: '已完成', cancelled: '已取消', interrupted: '已中断' }[row.state]))} · {new Date(row.createdAtMs).toLocaleString()}</small><small>{row.path || row.sourceDomain}</small>{row.error && <small role="alert">{row.error}</small>}</div>
            <div className="hbs-browser-library-actions">
              {(row.state === 'in_progress' || row.canResume) && <><button type="button" disabled={busy} onClick={() => { void run({ action: 'download', id: row.id, operation: row.paused || row.state === 'interrupted' ? 'resume' : 'pause' }) }}>{t(row.paused || row.state === 'interrupted' ? '继续' : '暂停')}</button><button type="button" disabled={busy} onClick={() => { void run({ action: 'download', id: row.id, operation: 'cancel' }) }}>{t('取消')}</button></>}
              {row.state === 'completed' && <><button type="button" disabled={busy} onClick={() => { void run({ action: 'download', id: row.id, operation: 'open' }) }}>{t('打开文件')}</button><button type="button" disabled={busy} onClick={() => { void run({ action: 'download', id: row.id, operation: 'show' }) }}>{t('所在文件夹')}</button></>}
              {row.state !== 'in_progress' && !row.canResume && <button type="button" disabled={busy} onClick={() => { void run({ action: 'download', id: row.id, operation: 'remove' }) }}>{t('移除记录')}</button>}
            </div>
          </div>)}
        {state && !(history ? filteredHistory.length : filteredDownloads.length) && <p className="hbs-browser-settings-empty">{t(query ? '没有匹配的记录' : history ? '暂无浏览历史' : '暂无下载')}</p>}
      </div>
    </>}
    {error && <p role="alert" className="hbs-browser-settings-error">{t(error)}</p>}
    {issue && <p role="status" className="hbs-browser-settings-error">{issue}</p>}
  </>
}
