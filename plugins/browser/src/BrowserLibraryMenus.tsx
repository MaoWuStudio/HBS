// SPDX-License-Identifier: MPL-2.0
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, File, FolderOpen, Globe, History, Pause, Play, Search, Settings2, Trash2, X } from 'lucide-react'
import type { HbsBrowserDownload, HbsBrowserLibraryRequest, HbsBrowserLibraryState } from '@hongbaoshu/frontend-api/plugin'
import { AnchoredPopup } from '../../shared/AnchoredPopup'
import { browserClient } from './bridge'
import { useBrowserEnvironment, useNativeSurfaceOverlay, usePrototypeText } from './environment'

type LibraryView = 'downloads' | 'history'
const HISTORY_RENDER_BATCH = 120
const activeDownload = (row: HbsBrowserDownload) => row.state === 'in_progress' || row.canResume

function ProgressRing({ value, paused = false, label }: { value: number | undefined; paused?: boolean; label: string }) {
  return <span className={`hbs-browser-progress-ring${value === undefined ? ' is-indeterminate' : ''}${paused ? ' is-paused' : ''}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === undefined ? undefined : Math.round(value * 100)}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle className="hbs-browser-progress-track" cx="12" cy="12" r="10" /><circle className="hbs-browser-progress-value" cx="12" cy="12" r="10" pathLength="100" strokeDasharray={`${value === undefined ? 25 : value * 100} 100`} /></svg>
  </span>
}
function fraction(rows: HbsBrowserDownload[]) {
  if (rows.some(row => !row.totalBytes)) return undefined
  const total = rows.reduce((sum, row) => sum + (row.totalBytes ?? 0), 0)
  return total ? Math.min(1, Math.max(0, rows.reduce((sum, row) => sum + (row.receivedBytes ?? 0), 0) / total)) : undefined
}
function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  const exponent = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1024 ** exponent)} ${['B', 'KB', 'MB', 'GB'][exponent]}`
}

function DownloadRow({ row, busy, run }: { row: HbsBrowserDownload; busy: boolean; run: (input: HbsBrowserLibraryRequest) => Promise<boolean> }) {
  const t = usePrototypeText(), { language } = useBrowserEnvironment()
  const active = activeDownload(row), completed = row.state === 'completed', resume = row.paused || row.state === 'interrupted'
  const operate = (operation: Extract<HbsBrowserLibraryRequest, { action: 'download' }>['operation']) => { void run({ action: 'download', id: row.id, operation }) }
  const state = row.paused ? '已暂停' : ({ in_progress: '下载中', completed: '已完成', cancelled: '已取消', interrupted: '已中断' }[row.state])
  return <li className="hbs-browser-download-row" data-download-id={row.id}>
    <File className="hbs-browser-library-file" size={22} aria-hidden="true" />
    <div className="hbs-browser-library-item-content">
      <button type="button" className="hbs-browser-library-file-link" disabled={!completed || busy} aria-label={completed ? `${t('打开文件')} ${row.safeFileName}` : undefined} title={row.path || row.originalFileName} onClick={() => operate('open')}>
        <span>{row.safeFileName}</span>
        <small>{completed ? <><span className="hbs-browser-download-meta">{fileSize(row.totalBytes || row.receivedBytes || 0)} · {new Date(row.completedAtMs ?? row.createdAtMs).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })}</span><span className="hbs-browser-download-open">{t('打开文件')}</span></> : row.state === 'in_progress' && !row.paused && row.sourceDomain ? row.sourceDomain : t(state)}</small>
      </button>
      {row.error && <p role="alert" className="hbs-browser-download-error">{row.error}</p>}
    </div>
    <div className="hbs-browser-library-row-actions">
      {active ? <>
        <button type="button" className="hbs-browser-library-icon hbs-browser-download-control" disabled={busy || !!resume && !row.canResume} aria-label={`${t(resume ? '继续下载' : '暂停下载')} ${row.safeFileName}`} title={t(resume ? '继续下载' : '暂停下载')} onClick={() => operate(resume ? 'resume' : 'pause')}>
          <ProgressRing value={fraction([row])} paused={!!resume} label={`${t('下载进度')} ${row.safeFileName}`} />
          <span className="hbs-browser-download-control-icon">{resume ? <Play size={12} aria-hidden="true" /> : <Pause size={12} aria-hidden="true" />}</span>
        </button>
        <button type="button" className="hbs-browser-library-icon hbs-browser-row-reveal" disabled={busy} aria-label={`${t('取消下载')} ${row.safeFileName}`} title={t('取消下载')} onClick={() => operate('cancel')}><X size={15} aria-hidden="true" /></button>
      </> : <>
        {completed && <button type="button" className="hbs-browser-library-icon hbs-browser-row-reveal" disabled={busy} aria-label={`${t('所在文件夹')} ${row.safeFileName}`} title={t('所在文件夹')} onClick={() => operate('show')}><FolderOpen size={16} aria-hidden="true" /></button>}
        <button type="button" className="hbs-browser-library-icon hbs-browser-row-reveal" disabled={busy} aria-label={`${t('移除记录')} ${row.safeFileName}`} title={t('从列表中移除，保留文件')} onClick={() => operate('remove')}><Trash2 size={15} aria-hidden="true" /></button>
      </>}
    </div>
  </li>
}

export function BrowserLibraryMenus({ visible, open, onOpen, onClose, openSettings }: { visible: boolean; open: LibraryView | null; onOpen: (view: LibraryView) => void; onClose: () => void; openSettings: () => void }) {
  const t = usePrototypeText(), { language } = useBrowserEnvironment()
  const [data, setData] = useState<HbsBrowserLibraryState | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [query, setQuery] = useState(''), [confirm, setConfirm] = useState(false)
  const [visibleHistoryCount, setVisibleHistoryCount] = useState(HISTORY_RENDER_BATCH)
  const sequence = useRef(0), pending = useRef(false), searchInput = useRef<HTMLInputElement>(null)
  const openRef = useRef(open)
  openRef.current = open
  useNativeSurfaceOverlay(!!open && visible)
  const refresh = useCallback(async (includeHistory: boolean) => {
    const request = ++sequence.current
    try {
      const value = await browserClient.request('library', includeHistory ? { action: 'list' } : { action: 'list', includeHistory: false })
      if (request !== sequence.current) return
      setData(previous => includeHistory
        ? value
        : {
            ...value,
            history: previous?.history ?? [],
            ...(previous?.issues?.history || value.issues ? { issues: { ...(previous?.issues?.history ? { history: previous.issues.history } : {}), ...value.issues } } : {}),
          })
    } catch (error) {
      if (request === sequence.current) setError(error instanceof Error ? error.message : String(error))
    }
  }, [])
  useEffect(() => {
    if (!visible) return
    void refresh(openRef.current === 'history')
    const stop = browserClient.subscribe(event => { if (event.type === 'library') void refresh(openRef.current === 'history') })
    return () => { sequence.current++; stop() }
  }, [refresh, visible])
  useEffect(() => {
    setQuery(''); setConfirm(false); setError(''); setVisibleHistoryCount(HISTORY_RENDER_BATCH)
    if (open) void refresh(open === 'history')
  }, [open, refresh])
  useEffect(() => { setVisibleHistoryCount(HISTORY_RENDER_BATCH) }, [query])
  const run = async (input: HbsBrowserLibraryRequest): Promise<boolean> => {
    if (pending.current) return false
    pending.current = true; setBusy(true); setError('')
    const request = ++sequence.current
    try { const value = await browserClient.request('library', input); if (request === sequence.current) setData(value); return true }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); return false }
    finally { pending.current = false; setBusy(false) }
  }
  const reopen = async (url: string) => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError('')
    try {
      const next = await browserClient.request('createTab', url.startsWith('file:') ? {} : { url })
      if (url.startsWith('file:') && next.activeTabId) await browserClient.request('open', { tabId: next.activeTabId, url })
      onClose()
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { pending.current = false; setBusy(false) }
  }
  const active = data?.downloads.filter(activeDownload) ?? [], paused = active.length > 0 && active.every(row => row.paused || row.state === 'interrupted')
  const search = query.trim().toLocaleLowerCase(language)
  const downloads = useMemo(
    () => open === 'downloads'
      ? (data?.downloads.filter(row => `${row.safeFileName} ${row.originalFileName} ${row.sourceDomain ?? ''}`.toLocaleLowerCase(language).includes(search)) ?? [])
      : [],
    [data?.downloads, language, open, search],
  )
  const history = useMemo(
    () => open === 'history'
      ? (data?.history.filter(row => `${row.title} ${row.url}`.toLocaleLowerCase(language).includes(search)) ?? [])
      : [],
    [data?.history, language, open, search],
  )
  const renderedHistory = history.slice(0, visibleHistoryCount)
  const remainingHistory = Math.max(0, history.length - renderedHistory.length)
  const today = new Date().toLocaleDateString(language), yesterday = new Date(Date.now() - 86400000).toLocaleDateString(language)
  let previousDay = ''
  return <>{(['history', 'downloads'] as const).map(view => {
    const isHistory = view === 'history', label = t(isHistory ? '历史记录' : '下载'), Icon = isHistory ? History : Download
    const canClear = isHistory ? !!data?.history.length : !!data?.downloads.some(row => !activeDownload(row))
    const toggle = () => open === view ? onClose() : onOpen(view)
    return <div key={view} data-web-pop={view} className="hbs-browser-toolbar-anchor">
      <button type="button" className={`hbs-browser-toolbar-action is-icon${!isHistory && active.length ? ' is-downloading' : ''}`} aria-label={label} title={!isHistory && active.length ? t(paused ? '下载已暂停' : '正在下载 {{count}} 个文件', { count: active.length }) : label} aria-haspopup="dialog" aria-expanded={open === view} onClick={toggle} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); onOpen(view) } }}>
        <Icon size={14} aria-hidden="true" />
        {!isHistory && active.length > 0 && <ProgressRing value={fraction(active)} paused={paused} label={t('下载进度')} />}
      </button>
      {visible && open === view && <AnchoredPopup className="hbs-browser-menu hbs-browser-library-panel" role="dialog" aria-label={label} onDismiss={() => { if (confirm) { setConfirm(false); searchInput.current?.focus() } else onClose() }} initialFocus="input" style={{ width: 360, maxHeight: 520, right: 0, top: 28 }}>
        <header><strong>{label}</strong><div>
          {!isHistory && <button type="button" className="hbs-browser-library-icon" disabled={busy} aria-label={t('打开下载文件夹')} title={t('打开下载文件夹')} onClick={() => { void run({ action: 'open-directory' }) }}><FolderOpen size={17} aria-hidden="true" /></button>}
          <button type="button" className="hbs-browser-library-icon" disabled={busy || !canClear} aria-label={t(isHistory ? '清空浏览历史' : '清空下载记录')} title={t(isHistory ? '清空浏览历史' : '清空下载记录')} onClick={() => setConfirm(true)}><Trash2 size={16} aria-hidden="true" /></button>
          {!isHistory && <button type="button" className="hbs-browser-library-icon" aria-label={t('下载设置')} title={t('下载设置')} onClick={() => { onClose(); openSettings() }}><Settings2 size={17} aria-hidden="true" /></button>}
        </div></header>
        <label className="hbs-browser-library-search"><Search size={15} aria-hidden="true" /><input ref={searchInput} type="search" aria-label={t(isHistory ? '搜索浏览历史' : '搜索下载记录')} placeholder={t(isHistory ? '搜索浏览历史' : '搜索下载记录')} value={query} onChange={event => setQuery(event.target.value)} /></label>
        {error && <p role="alert" className="hbs-browser-download-error">{t(error)}</p>}
        {data?.issues?.[view] && <p role="status" className="hbs-browser-download-error">{data.issues[view]}</p>}
        {confirm && <div role="alertdialog" aria-label={t('清空记录')} className="hbs-browser-library-confirm">
          <p>{t(isHistory ? '将清空浏览历史，此操作无法撤销。' : '将清除已结束的下载记录，保留下载文件和正在进行的下载。')}</p><footer><button type="button" disabled={busy} autoFocus onClick={() => { setConfirm(false); searchInput.current?.focus() }}>{t('取消')}</button><button type="button" disabled={busy} onClick={() => { void run({ action: isHistory ? 'clear-history' : 'clear-downloads' }).then(done => { if (done) { setConfirm(false); searchInput.current?.focus() } }) }}>{t('清空记录')}</button></footer>
        </div>}
        <div
          className="hbs-browser-library-scroll"
          onScroll={isHistory && remainingHistory > 0 ? (event) => {
            const target = event.currentTarget
            if (target.scrollTop + target.clientHeight >= target.scrollHeight - 160) {
              setVisibleHistoryCount(count => count + HISTORY_RENDER_BATCH)
            }
          } : undefined}
        >
          {isHistory ? <>
            {renderedHistory.map(row => {
              const day = new Date(row.visitedAt).toLocaleDateString(language), heading = previousDay !== day
              previousDay = day
              return <Fragment key={row.id}>
                {heading && <h3>{day === today ? t('今天') : day === yesterday ? t('昨天') : day}</h3>}
                <div className="hbs-browser-history-row">
                  <button type="button" className="hbs-browser-history-link" title={row.url} disabled={busy} onClick={() => { void reopen(row.url) }}><Globe size={16} aria-hidden="true" /><span>{row.title || row.url}</span><time dateTime={new Date(row.visitedAt).toISOString()}>{new Date(row.visitedAt).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })}</time></button>
                  <button type="button" className="hbs-browser-library-icon hbs-browser-row-reveal" disabled={busy} aria-label={`${t('删除记录')} ${row.title || row.url}`} title={t('从历史记录中删除')} onClick={() => { void run({ action: 'remove-history', id: row.id }) }}><X size={14} aria-hidden="true" /></button>
                </div>
              </Fragment>
            })}
            {remainingHistory > 0 && (
              <button
                type="button"
                className="hbs-browser-subtle-action"
                style={{ width: '100%', marginTop: 6 }}
                onClick={() => setVisibleHistoryCount(count => count + HISTORY_RENDER_BATCH)}
              >
                {t('显示更多（还有 {{count}} 条）', { count: remainingHistory })}
              </button>
            )}
          </> : <ul className="hbs-browser-download-list">{downloads.map(row => <DownloadRow key={row.id} row={row} busy={busy} run={run} />)}</ul>}
          {data && !(isHistory ? history.length : downloads.length) && <p className="hbs-browser-library-empty">{t(search ? '没有匹配的记录' : isHistory ? '暂无浏览历史' : '暂无下载')}</p>}
        </div>
      </AnchoredPopup>}
    </div>
  })}</>
}
