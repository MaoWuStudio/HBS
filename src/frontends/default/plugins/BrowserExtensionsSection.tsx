// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Check, Download, FileArchive, FolderOpen, LoaderCircle, Pin, Plus, Puzzle, X } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { BROWSER_SHELVES, type BrowserCatalogEntry } from '@shared/browser/browserExtensionCatalog'
import type { BrowserExtensionEntry, BrowserExtensionCandidate, BrowserExtensionsRequest } from '@shared/browser/browserExtensions'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { useBuiltinModules } from '@/features/extensions/BuiltinModuleRegistry'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { SearchField } from '@/components/ui/SearchField'
import { useNativeDialog } from '@/components/ui/useNativeDialog'

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const matches = (query: string, ...values: string[]) => values.some(value => value.normalize('NFKC').toLowerCase().includes(query))

export function useBrowserExtensions(active: boolean) {
  const t = useAgentToolsText()
  const modules = useBuiltinModules()
  const enabled = modules.snapshot.modules.browser && !modules.loading
  const [count, setCount] = useState(0)
  const [extensions, setExtensions] = useState<BrowserExtensionEntry[]>([])
  const [catalog, setCatalog] = useState<BrowserCatalogEntry[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [candidates, setCandidates] = useState<BrowserExtensionCandidate[] | null>(null)
  const pending = useRef(false)
  const revision = useRef(0)
  const importRevision = useRef(0)
  const sync = useCallback(async (force = false) => {
    const seq = ++revision.current
    const bridge = window.workbench
    if (!active || !enabled) {
      try {
        const n = await bridge?.browserWorkbenchExtensionCount?.()
        if (seq === revision.current) setCount(n ?? 0)
      } catch { /* The full list reports read failures on demand. */ }
      if (!active) return
    }
    const entries = bridge?.browserWorkbenchExtensionCatalog?.(force).then(items => {
      if (seq === revision.current) setCatalog(items)
    })
    const list = enabled && bridge?.browserWorkbenchExtensionsRequest?.({ action: force ? 'check-updates' : 'list' }).then(state => {
      if (seq === revision.current) { setExtensions(state.extensions); setCount(state.extensions.length) }
    })
    try { await Promise.all([entries, list]) } catch (reason) { if (seq === revision.current) setError(message(reason)) }
  }, [active, enabled])
  useEffect(() => {
    if (!active || !enabled) { setCandidates(null); setExtensions([]) }
    void sync()
    const stop = window.workbench?.onBrowserWorkbenchExtensionsChanged?.(() => { void sync() })
    return () => { revision.current++; importRevision.current++; stop?.() }
  }, [sync, active, enabled])
  async function run(input: BrowserExtensionsRequest | 'refresh') {
    if (pending.current) return false
    pending.current = true
    setError('')
    setNotice('')
    setBusy(typeof input === 'string' ? input : input.action === 'install-catalog' ? input.catalogId : input.action)
    try {
      if (input === 'refresh') { await sync(true); return true }
      if (!enabled) return false
      const bridge = window.workbench
      const batch = importRevision.current
      const next = await bridge.browserWorkbenchExtensionsRequest(input)
      if (input.action === 'discover' && batch === importRevision.current) setCandidates(next.candidates ?? [])
      const ids = next.candidates?.map(item => item.id)
      const state = input.action === 'pick' && ids?.length
        ? await bridge.browserWorkbenchExtensionsRequest({ action: 'install', candidateIds: ids }) : next
      if (state.results) {
        setCandidates(null)
        setNotice(state.results.map(result => result.name + ' · ' + (result.error ?? t(result.status === 'installed' ? '已安装' : '已取消'))).join('，'))
      }
      setCount(state.extensions.length)
      setExtensions(state.extensions)
      return true
    } catch (reason) { setError(message(reason)); return false }
    finally { setBusy(''); pending.current = false }
  }
  const actions = [
    { label: t('从 Chrome / Edge 导入'), icon: Download, click: () => { setCandidates([]); void run({ action: 'discover' }) } },
    { label: t('本地安装 (ZIP / CRX)'), icon: FileArchive, click: () => void run({ action: 'pick', kind: 'archive' }) },
    { label: t('安装扩展文件夹'), icon: FolderOpen, click: () => void run({ action: 'pick', kind: 'folder' }) },
  ]
  return { enabled, enable: () => modules.setEnabled('browser', true).catch(reason => setError(message(reason))),
    count, extensions, catalog, busy, error, notice, candidates, actions, run,
    dismiss: () => { importRevision.current++; setCandidates(null) } }
}

type Model = ReturnType<typeof useBrowserExtensions>
function Icon({ icon }: { icon?: string }) {
  const [failed, setFailed] = useState<string>()
  return icon && icon !== failed
    ? <img alt="" width={28} height={28} src={icon} onError={() => setFailed(icon)} />
    : <Puzzle aria-hidden="true" size={24} />
}
function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const t = useAgentToolsText()
  useNativeDialog(ref, { onDismiss: close })
  return <dialog className="hbs-browser-extensions-dialog" ref={ref} aria-labelledby={id}>
    <header><h2 id={id}>{title}</h2><button type="button" className="hbs-plugins-icon-btn" onClick={close} aria-label={t('关闭')}><X size={16} aria-hidden="true" /></button></header>
    {children}
  </dialog>
}

function ImportDialog({ model }: { model: Model }) {
  const t = useAgentToolsText()
  const [selected, setSelected] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const items = model.candidates?.filter(item => matches(filter.trim().normalize('NFKC').toLowerCase(), item.name, item.source)) ?? []
  const available = items.filter(item => !item.installed).map(item => item.id)
  const all = available.length > 0 && available.every(id => selected.includes(id))
  const toggle = (ids: string[], on: boolean) => setSelected(current => on ? [...new Set([...current, ...ids])] : current.filter(id => !ids.includes(id)))
  return <Dialog title={t('从 Chrome / Edge 导入')} close={model.dismiss}>
    <p>{t('仅导入扩展安装包，不包含原浏览器中的个人配置与用户脚本数据。')}</p>
    <SearchField value={filter} onValueChange={setFilter} aria-label={t('搜索浏览器扩展')} placeholder={t('搜索浏览器扩展…')} />
    <label><input type="checkbox" disabled={!available.length} checked={all} onChange={() => toggle(available, !all)} />{t('全选未安装项')}</label>
    <div className="hbs-browser-import-list">
      {items.map(item => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)}
        disabled={item.installed || !!model.busy} onChange={event => toggle([item.id], event.target.checked)} />
        <Icon icon={item.icon} /><span>{item.name}<small>{item.version} · {item.source}</small></span>{item.installed && t('已安装')}</label>)}
      {!items.length && <p>{t(model.busy ? '正在查找扩展…' : '未找到可导入的扩展')}</p>}
    </div>
    {model.error && <p role="alert">{model.error}</p>}
    <footer><button type="button" className="hbs-plugins-add-btn" disabled={!selected.length || !!model.busy}
      onClick={() => void model.run({ action: 'install', candidateIds: selected })}>{t('安装所选扩展')} ({selected.length})</button></footer>
  </Dialog>
}

function ExtensionDialog({ ext, model, close }: { ext: BrowserExtensionEntry; model: Model; close: () => void }) {
  const t = useAgentToolsText()
  const navigate = useNavigate()
  const [removing, setRemoving] = useState(false)
  const [clearData, setClearData] = useState(false)
  const openOptions = async () => {
    if (!await model.run({ action: 'options', id: ext.id })) return
    close()
    useWorkbenchStore.getState().openWorkbenchSurface('browser', { placement: 'docked' })
    navigate('/')
  }
  return <Dialog title={ext.name} close={close}>
    <p>{ext.version} · {t(ext.source)}</p>
    <p>{t('权限')}　{ext.permissions.join(' · ') || '—'}</p>
    <p>{t('可访问站点')}　{ext.sites.map(site => site === '<all_urls>' ? t('所有网站') : site).join(' · ') || '—'}</p>
    {([['enabled', '启用扩展'], ['pinned', '固定到浏览器工具栏'], ['allowFileAccess', '允许访问本地文件'], ['allowUserScripts', '允许运行用户脚本']] as const)
      .map(([key, label]) => key === 'allowUserScripts' && !ext.requestsUserScripts ? null : <label key={key}>
        <input type="checkbox" role="switch" checked={ext[key]} disabled={!!model.busy} onChange={event =>
          void model.run({ action: 'configure', id: ext.id, [key]: event.target.checked })} />{t(label)}</label>)}
    {(model.error || ext.error || ext.updateError) && <p role="alert">{model.error || ext.error || ext.updateError}</p>}
    {removing && <label><input type="checkbox" checked={clearData} onChange={event => setClearData(event.target.checked)} />{t('同时清除扩展数据（无法恢复）')}</label>}
    <footer>{removing ? <>
      <button type="button" className="hbs-plugin-btn" onClick={() => setRemoving(false)}>{t('取消')}</button>
      <button type="button" className="hbs-plugin-btn" disabled={!!model.busy} onClick={() => void model.run({ action: 'remove', id: ext.id, clearData }).then(ok => { if (ok) close() })}>{t('确认移除')}</button>
    </> : <>
      {ext.options && <button type="button" className="hbs-plugin-btn" disabled={!!model.busy || !ext.enabled} onClick={() => void openOptions()}>{t('打开扩展选项')}</button>}
      <button type="button" className="hbs-plugin-btn" disabled={!!model.busy || !ext.enabled} onClick={() => void model.run({ action: 'reload', id: ext.id })}>{t('重新加载')}</button>
      <button type="button" className="hbs-plugin-btn" disabled={!!model.busy} onClick={() => setRemoving(true)}>{t('移除扩展')}</button>
    </>}</footer>
  </Dialog>
}

export function BrowserExtensionsSection({ model, query }: { model: Model; query: string }) {
  const t = useAgentToolsText()
  const { locale } = useI18n()
  const [detail, setDetail] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const current = model.extensions.find(item => item.id === detail)
  const installed = model.extensions.filter(item => matches(query, item.name, item.source))
  const entries = model.catalog.filter(item => matches(query, item.name, item.author, item.summary, item.summaryEn ?? '', t(BROWSER_SHELVES[item.category])))
  const catalogShelves = { featured: '精选推荐', ...BROWSER_SHELVES }
  const byEntry = (entry: BrowserCatalogEntry) => model.extensions.find(ext => ext.catalogId === entry.id || entry.knownExtensionIds?.includes(ext.id))
  return <>
    {!model.enabled && <div className="hbs-plugins-banner">{t('启用内置浏览器后即可安装和管理浏览器扩展。')}
      <button type="button" className="hbs-plugin-btn" onClick={() => void model.enable()}>{t('启用内置浏览器')}</button></div>}
    {model.error && <div className="hbs-plugins-banner hbs-plugins-banner-error" role="alert">{model.error}</div>}
    {model.notice && <div className="hbs-plugins-banner" role="status">{model.notice}</div>}
    {installed.length > 0 && <section className="hbs-plugins-shelf">
      <h2 className="hbs-plugins-shelf-title">{t('已安装的浏览器扩展')}</h2>
      <div className="hbs-plugins-grid">{installed.map(ext => <div key={ext.id} className="hbs-plugins-row">
        <button type="button" className="hbs-plugins-row-trigger" onClick={() => setDetail(ext.id)}>
          <Icon icon={ext.icon} />
          <span className="hbs-plugins-row-body"><span className="hbs-plugins-row-name">{ext.name}</span>
            <span className="hbs-plugins-row-desc">{ext.version} · {t(ext.source)}</span>
            {(ext.error || ext.updateError) && <span className="hbs-plugins-badge hbs-plugins-badge-warn">{ext.error || ext.updateError}</span>}
          </span>
        </button>
        <button type="button" className="hbs-plugins-icon-btn" aria-pressed={ext.pinned} disabled={!!model.busy}
          aria-label={t('固定到浏览器工具栏') + ' ' + ext.name} data-hbs-tooltip={t(ext.pinned ? '取消固定' : '固定到浏览器工具栏')}
          onClick={() => void model.run({ action: 'configure', id: ext.id, pinned: !ext.pinned })}><Pin aria-hidden="true" size={15} fill={ext.pinned ? 'currentColor' : 'none'} /></button>
        <button type="button" className="hbs-plugins-switch" role="switch" aria-label={t('启用扩展') + ' ' + ext.name}
          aria-checked={ext.enabled} disabled={!!model.busy} onClick={() => void model.run({ action: 'configure', id: ext.id, enabled: !ext.enabled })}>
          <span className="hbs-plugins-switch-track"><span className="hbs-plugins-switch-thumb" /></span>
        </button>
      </div>)}</div>
    </section>}
    {!installed.length && !entries.length && query && <p className="hbs-plugins-empty">{t('没有匹配的浏览器扩展')}</p>}
    {Object.entries(catalogShelves).map(([id, title]) => {
      const items = entries.filter(entry => id === 'featured' ? entry.featured && !query : entry.category === id)
      if (!items.length) return null
      return <section key={id} className="hbs-plugins-shelf">
        <div className="hbs-plugins-shelf-head">
          <h2 className="hbs-plugins-shelf-title">{t(title)}</h2>
          {items.length > 6 && <button type="button" className="hbs-plugins-shelf-toggle" aria-expanded={!!expanded[id]}
            onClick={() => setExpanded(values => ({ ...values, [id]: !values[id] }))}>{t(expanded[id] ? '收起' : '展开全部')}</button>}
        </div>
        <div className="hbs-plugins-grid">{(expanded[id] ? items : items.slice(0, 6)).map(entry => {
          const ext = byEntry(entry)
          const loading = model.busy === entry.id
          return <div className="hbs-plugins-row" key={entry.id}>
            <Icon icon={ext?.icon ?? entry.icon} />
            <span className="hbs-plugins-row-body"><span className="hbs-plugins-row-name">{entry.name}</span>
              <span className="hbs-plugins-row-desc">{locale.startsWith('zh') ? entry.summary : entry.summaryEn ?? entry.summary}</span>
              <span className="hbs-plugins-row-desc">{entry.author} · {entry.license}</span>
            </span>
            {ext ? <button type="button" className="hbs-plugins-badge hbs-plugins-badge-ok" onClick={() => setDetail(ext.id)}>
              <Check aria-hidden="true" size={14} />{t(ext.enabled ? '已安装' : '已停用')}</button>
              : <button type="button" className="hbs-plugins-plus-btn" disabled={!model.enabled || !!model.busy}
                aria-label={t('安装') + ' ' + entry.name} data-hbs-tooltip={entry.source.repository}
                onClick={() => void model.run({ action: 'install-catalog', catalogId: entry.id })}>
                {loading ? <LoaderCircle aria-hidden="true" size={16} className="hbs-plugins-spin" /> : <Plus aria-hidden="true" size={16} />}</button>}
          </div>
        })}</div>
      </section>
    })}
    <p className="hbs-plugins-disclaimer">{t('精选扩展从作者的 GitHub Releases 下载最新正式版。其他扩展可从本机 Chrome 或 Edge 导入。')}</p>
    {model.candidates && <ImportDialog model={model} />}
    {current && <ExtensionDialog ext={current} model={model} close={() => setDetail('')} />}
  </>
}
