// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, Cookie, Download, FileText, History, KeyRound, Loader2, X } from 'lucide-react'
import type { BrowserAppBoundCount, BrowserImportInspection, BrowserImportStoreSummary, BrowserImportResult, BrowserImportSource } from '@shared/browser/browserUserData'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useBrowserServiceText } from './useBrowserServiceText'
import './BrowserImportDialog.css'

function SourceIcon({ browser }: { browser?: 'chrome' | 'edge' }) {
  if (!browser) return <FileText size={16} aria-hidden="true" />
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20">{browser === 'chrome' ? <>
    <circle cx="10" cy="10" r="9" fill="#dfab45" /><path d="M2 6a9 9 0 0 1 16.6 1H10l-4 6Z" fill="#d96049" /><path d="M2 6l5 9h6l-3 4A9 9 0 0 1 2 6" fill="#639873" /><circle cx="10" cy="10" r="4" fill="#578fbe" stroke="white" />
  </> : <><path d="M18.5 12.5c-1 5-6 7-10 6A9 9 0 0 1 1 10C1 2 11-2 17 4c4 5 1 9-3 9-3 0-5-1.5-5-4 2 3 6 1 4-1C8 3 3 10 7 14c3 3 9 2 11.5-1.5Z" fill="#438bac" /><path d="M1 10C1 4 5 1 10 1c4 0 7 2 8.5 5-3-2-7-2-9 0-3-1-6 1-8.5 4Z" fill="#54ad95" /></>}</svg>
}

const types = [
  { key: 'passwords', Icon: KeyRound, label: '已保存的密码' },
  { key: 'cookies', Icon: Cookie, label: 'Cookie（网站登录状态）' },
  { key: 'history', Icon: History, label: '浏览记录' },
] as const
type Kind = typeof types[number]['key']

function describeStore(text: (source: string) => string, store: BrowserImportStoreSummary) {
  if (store.status === 'locked') return text('文件被浏览器占用，请关闭浏览器后重试')
  if (store.status === 'unreadable') return text('数据文件无法读取')
  if (store.importable > 0) return text(store.appBound ? '可导入 {{n}} 条 · {{m}} 条受 v20 保护将跳过' : '可导入 {{n}} 条')
    .replace('{{n}}', String(store.importable)).replace('{{m}}', String(store.appBound))
  if (store.appBound > 0) return text('{{m}} 条受应用绑定加密（v20）保护，无法直接读取').replace('{{m}}', String(store.appBound))
  return text('此配置下暂无可导入记录')
}

export function BrowserImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void
  onImported?: () => void
}) {
  const text = useBrowserServiceText(), ref = useRef<HTMLDialogElement>(null), title = useId(), selectId = useId()
  const [sources, setSources] = useState<BrowserImportSource[]>([]), [id, setId] = useState('csv')
  const [selection, setSelection] = useState({ passwords: true, cookies: true, history: true })
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(true), [error, setError] = useState('')
  const [result, setResult] = useState<BrowserImportResult>()
  const [inspection, setInspection] = useState<BrowserImportInspection>()
  const [inspectionAttempt, setInspectionAttempt] = useState(0)
  const source = sources.find(row => row.id === id), csv = id === 'csv'
  const store = (key: Kind) => {
    if (!inspection) return undefined
    if (key === 'history') return { status: inspection.history.status, importable: inspection.history.records, appBound: 0 }
    return inspection[key]
  }
  const enabled = (key: Kind) => {
    const summary = store(key)
    return csv ? key === 'passwords' : summary?.status === 'ready' && summary.importable > 0
  }
  const checked = (key: Kind) => enabled(key) && selection[key]
  const description = (key: Kind) => {
    if (loading || !csv && !inspection) return text('正在检查可导入数据…')
    if (csv) return text(key === 'passwords' ? '从浏览器或密码管理器导出的 CSV 文件读取' : 'CSV 仅包含账号密码')
    return describeStore(text, store(key)!)
  }
  const retryProfile = Boolean(result?.issues.some(issue => issue === 'browser_source_locked' || issue === 'browser_passwords_import_failed' || issue === 'browser_cookies_import_failed' || issue === 'browser_history_import_failed'))
  const retryCsv = Boolean(result?.issues.includes('browser_csv_import_failed'))
  useNativeSurfaceOverlay(true)
  useNativeDialog(ref, { onDismiss: onClose, canDismiss: reason => reason === 'close' || !busy })
  useEffect(() => {
    let active = true
    void window.workbench.browserUserDataRequest({ method: 'listImportSources' }).then(value => {
      if (!active || !('sources' in value)) return
      setSources(value.sources)
      setId(value.sources[0]?.id ?? 'csv')
    }).catch(() => { if (active) setError('无法读取浏览器配置') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (csv) return
    let current = true
    void window.workbench.browserUserDataRequest({ method: 'inspectImportSource', sourceId: id }).then(value => {
      if (!('inspection' in value)) throw new Error('browser_inspection_unavailable')
      if (current) setInspection(value.inspection)
    }).catch(() => {
      const unreadable = { status: 'unreadable', importable: 0, appBound: 0 } as const
      if (current) setInspection({ passwords: unreadable, cookies: unreadable, history: { status: 'unreadable', records: 0 } })
    })
    return () => { current = false }
  }, [csv, id, inspectionAttempt])
  const select = (sourceId: string) => {
    setId(sourceId); setInspection(undefined); setError('')
    setSelection({ passwords: true, cookies: true, history: true })
  }
  const retry = () => { select(id); setResult(undefined); setInspectionAttempt(n => n + 1) }
  const importData = async (sourceId = id) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const response = await window.workbench.browserUserDataRequest({
        method: 'importBrowserData', sourceId, passwords: sourceId === 'csv' || checked('passwords'),
        cookies: sourceId !== 'csv' && checked('cookies'), history: sourceId !== 'csv' && checked('history'),
      })
      if ('imported' in response && response.imported) { setId(sourceId); setResult(response.imported); onImported?.() }
    } catch { setError('导入失败，请重新选择来源并重试') }
    finally { setBusy(false) }
  }
  const labels = {
    browser_source_locked: '来源文件被占用或正在更新，请关闭浏览器后重试。',
    browser_passwords_import_failed: '无法导入此配置的已保存密码。',
    browser_cookies_import_failed: '无法导入此配置的 Cookie。',
    browser_history_import_failed: '无法导入此配置的浏览记录。',
    browser_csv_import_failed: '无法导入密码，请检查 CSV 表头和本机加密存储。',
    browser_profile_credentials_unavailable: '当前无法从此配置直接导入密码或登录 Cookie。',
  }
  const sourceName = (row: BrowserImportSource) => (row.browser === 'chrome' ? 'Google Chrome' : 'Microsoft Edge') + ' · ' + row.name
  const displayCount = (value: BrowserAppBoundCount) => typeof value === 'number' ? String(value) : text(value === 'browser_source_locked' ? '文件被占用' : '无法读取')
  return <dialog ref={ref} className="hbs-browser-import-dialog" aria-labelledby={title}
    {...({ closedby: busy ? 'none' : 'any' } as Record<string, unknown>)}>
    <header><div><h2 id={title}>{text('从浏览器导入')}</h2><p>{text('选择要导入到内置浏览器的数据')}</p></div>
      <button type="button" aria-label={text('关闭')} disabled={busy} onClick={onClose}><X size={16} /></button></header>
    <div className="hbs-browser-import-body">
      {result ? <div role="status" className="hbs-browser-import-notice">
        <strong>{text('已导入 {{p}} 条密码 · {{c}} 条 Cookie · {{h}} 条浏览记录').replace('{{p}}', String(result.passwords)).replace('{{c}}', String(result.cookies)).replace('{{h}}', String(result.history))}</strong>
        {!!result.skipped && <p>{text('已跳过 {{n}} 条重复或无效记录').replace('{{n}}', String(result.skipped))}</p>}
        {result.appBoundSkipped?.passwords !== undefined && <p>{text('未导入的 v20 密码条目：{{n}}').replace('{{n}}', displayCount(result.appBoundSkipped.passwords))}</p>}
        {result.appBoundSkipped?.cookies !== undefined && <p>{text('未导入的 v20 Cookie 条目：{{n}}').replace('{{n}}', displayCount(result.appBoundSkipped.cookies))}</p>}
        {result.issues.map(issue => <p key={issue}>{text(labels[issue])}</p>)}
      </div> : <>
        <div className="hbs-browser-import-source"><label htmlFor={selectId}>{text('数据来源')}</label>
          <div className="hbs-browser-import-select-wrap"><SourceIcon browser={source?.browser} /><ThemedSelect id={selectId} value={id} disabled={busy || loading} onChange={e => select(e.target.value)}>
            {sources.map(row => <option key={row.id} value={row.id}>{sourceName(row)}</option>)}
            <option value="csv">{text('从 CSV 文件导入密码…')}</option>
          </ThemedSelect><ChevronDown size={14} aria-hidden="true" /></div>
        </div>
        <div className="hbs-browser-import-types">
          {types.map(({ key, Icon, label }) => <div key={key}>
            <span className="hbs-browser-import-type-icon"><Icon size={15} aria-hidden="true" /></span>
            <span className="hbs-browser-import-type-copy"><strong>{text(label)}</strong><small id={selectId + key}>{description(key)}</small></span>
            <button type="button" className="hbs-browser-switch" role="switch" aria-label={text(label)} aria-describedby={selectId + key}
              aria-checked={checked(key)} disabled={loading || !enabled(key) || busy} onClick={() => setSelection(previous => ({ ...previous, [key]: !previous[key] }))} />
          </div>)}
        </div>
        {!csv && inspection && Object.values(inspection).some(item => item.status === 'locked') && <div className="hbs-browser-import-notice hbs-browser-import-recheck" role="status">
          <span>{text('所选浏览器正在运行并占用数据文件，关闭该浏览器后可重新检测')}</span>
          <button type="button" className="hbs-browser-import-link" disabled={busy} onClick={retry}>{text('重新检测')}</button>
        </div>}
        {!csv && !!inspection?.passwords.appBound && <button type="button" className="hbs-browser-import-link" disabled={busy} onClick={() => void importData('csv')}>{text('改从导出的 CSV 文件导入完整密码…')}</button>}
        {error && <div role="alert">{text(error)}</div>}
      </>}
    </div>
    <footer>{result ? <>{(retryProfile || retryCsv) && <button type="button" onClick={retry}>{text('重试')}</button>}<button type="button" className="is-primary" onClick={onClose}>{text('完成')}</button></> : <>
      <button type="button" disabled={busy} onClick={onClose}>{text('取消')}</button>
      <button type="button" className="is-primary" disabled={busy || loading || !types.some(({ key }) => checked(key))} onClick={() => void importData()}>{busy ? <Loader2 size={14} className="hbs-browser-import-spin" /> : <Download size={14} />}{text('导入')}</button>
    </>}</footer>
  </dialog>
}
