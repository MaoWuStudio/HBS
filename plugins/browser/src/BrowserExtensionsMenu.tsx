// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, FolderOpen, Info, MoreHorizontal, Pin, Plus, Puzzle, Search, X } from 'lucide-react'
import type { HbsBrowserExtensionEntry, HbsBrowserExtensionsRequest, HbsBrowserExtensionsState } from '@hongbaoshu/frontend-api/plugin'
import { browserClient } from './bridge'
import { useNativeSurfaceOverlay, usePrototypeText } from './environment'
import { AnchoredPopup } from '../../shared/AnchoredPopup'
import './BrowserExtensionsMenu.css'

function ExtensionIcon({ extension }: { extension: { icon?: string } }) { return extension.icon ? <img src={extension.icon} alt="" width="20" height="20" /> : <Puzzle size={18} aria-hidden="true" /> }
export function BrowserExtensionsMenu({ visible, closeSignal, onOpen }: { visible: boolean; closeSignal: boolean; onOpen: () => void }) {
  const t = usePrototypeText()
  const [data, setData] = useState<HbsBrowserExtensionsState>({ extensions: [] })
  const [view, setView] = useState<'list' | 'manage' | 'import' | null>(null)
  const [query, setQuery] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [add, setAdd] = useState(false)
  const [details, setDetails] = useState<string | null>(null), [removing, setRemoving] = useState<HbsBrowserExtensionEntry | null>(null), [clearData, setClearData] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const pending = useRef(false), sequence = useRef(0), trigger = useRef<HTMLButtonElement>(null)
  useNativeSurfaceOverlay(Boolean(view && visible))
  const refresh = useCallback(async () => {
    const revision = ++sequence.current
    try { const next = await browserClient.request('extensions', { action: 'list' }); if (revision === sequence.current) setData(current => ({ ...current, extensions: next.extensions })) }
    catch (error) { if (revision === sequence.current) setError(error instanceof Error ? error.message : String(error)) }
  }, [])
  useEffect(() => { if (!visible) return; void refresh(); const stop = browserClient.subscribe(event => { if (event.type === 'extensions') void refresh() }); return () => { sequence.current++; stop() } }, [refresh, visible])
  useEffect(() => { if (!visible || closeSignal) { setView(null); void browserClient.request('extensions', { action: 'close-popup' }).catch(() => {}) } }, [visible, closeSignal])
  const run = async (request: HbsBrowserExtensionsRequest) => {
    if (pending.current) return null
    pending.current = true; setBusy(true); setError(''); sequence.current++
    try { const next = await browserClient.request('extensions', request); setData(current => ({ ...current, ...next })); return next }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); return null }
    finally { pending.current = false; setBusy(false) }
  }
  const close = () => { setView(null); setRemoving(null); setAdd(false); setQuery(''); trigger.current?.focus() }
  const open = () => { onOpen(); setView('list'); setQuery(''); setError(''); void refresh() }
  const activate = (extension: HbsBrowserExtensionEntry, button: HTMLButtonElement) => {
    const rect = button.getBoundingClientRect(), anchor = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    setView(null)
    void run({ action: 'activate', id: extension.id, anchor }).then(result => { if (!result) { onOpen(); setView('list') } })
  }
  const pick = async (kind: 'folder' | 'archive') => { setAdd(false); const next = await run({ action: 'pick', kind }); if (next?.candidates?.length) await run({ action: 'install', candidateIds: next.candidates.map(item => item.id) }) }
  const discover = async () => { setAdd(false); setSelected([]); setQuery(''); setView('import'); await run({ action: 'discover' }) }
  const toggle = (extension: HbsBrowserExtensionEntry, key: 'enabled' | 'allowFileAccess' | 'allowUserScripts', label: string) => <button type="button" className="hbs-browser-extension-switch" role="switch" aria-checked={extension[key]} aria-label={`${extension.name} · ${t(label)}`} disabled={busy} onClick={() => void run({ action: 'configure', id: extension.id, [key]: !extension[key] })}><span /></button>
  const items = data.extensions.filter(item => `${item.name} ${item.source}`.toLowerCase().includes(query.toLowerCase()))
  return <>
    <div className="hbs-browser-extension-pins">{data.extensions.filter(item => item.enabled && item.pinned).map(extension => <button key={extension.id} type="button" className="hbs-browser-toolbar-action is-icon hbs-browser-extension-pinned" disabled={extension.actionEnabled === false} aria-label={extension.actionTitle || extension.name} title={extension.actionTitle || extension.name} onClick={event => activate(extension, event.currentTarget)}><ExtensionIcon extension={extension} />{extension.badge && <small style={{ backgroundColor: extension.badgeColor, color: extension.badgeTextColor }}>{extension.badge}</small>}</button>)}</div>
    <div className="hbs-browser-toolbar-anchor" data-web-pop="extensions">
      <button ref={trigger} type="button" className="hbs-browser-toolbar-action is-icon" aria-label={t('扩展')} title={t('扩展')} aria-haspopup="dialog" aria-expanded={Boolean(view)} onClick={() => view ? close() : open()}><Puzzle size={16} aria-hidden="true" /></button>
      {view && <AnchoredPopup className="hbs-browser-menu hbs-browser-extensions" role="dialog" aria-label={t(view === 'import' ? '从浏览器导入' : view === 'manage' ? '管理扩展' : '扩展')} onDismiss={close} initialFocus="input,button" style={{ width: 300, top: 28, right: 0 }}>
        <header>{view !== 'list' && <button type="button" className="hbs-extension-icon-button" aria-label={t('返回')} onClick={() => { setView(view === 'import' ? 'manage' : 'list'); setQuery(''); setDetails(null); setRemoving(null) }}><ArrowLeft size={15} aria-hidden="true" /></button>}<strong>{t(view === 'import' ? '从浏览器导入' : view === 'manage' ? '管理扩展' : '扩展')}</strong>{view === 'manage' && <button type="button" className="hbs-extension-icon-button" aria-label={t('添加扩展')} title={t('添加扩展')} aria-expanded={add} onClick={() => setAdd(!add)}><Plus size={16} aria-hidden="true" /></button>}<button type="button" className="hbs-extension-icon-button" aria-label={t('关闭')} onClick={close}><X size={15} aria-hidden="true" /></button></header>
        {add && <div className="hbs-extension-add"><button type="button" disabled={busy} onClick={() => void discover()}>{t('从 Edge / Chrome 导入')}</button><button type="button" disabled={busy} onClick={() => void pick('archive')}>{t('安装 ZIP / CRX…')}</button><button type="button" disabled={busy} onClick={() => void pick('folder')}>{t('安装文件夹…')}</button></div>}
        {error && <div role="alert" className="hbs-browser-download-error">{error}</div>}
        {view !== 'list' && <label className="hbs-browser-library-search"><Search size={14} aria-hidden="true" /><input aria-label={t('搜索扩展')} placeholder={t('搜索扩展')} value={query} onChange={event => setQuery(event.target.value)} />{view === 'import' && <span tabIndex={0} role="img" aria-label={t('仅导入安装包，不包含原浏览器的配置和用户脚本')} title={t('仅导入安装包，不包含原浏览器的配置和用户脚本')}><Info size={14} aria-hidden="true" /></span>}</label>}
        {removing ? (() => { const [before, after = ''] = t('移除扩展 {{name}}？').split('{{name}}'); return <div className="hbs-extension-remove"><p>{before}<strong>{removing.name}</strong>{after}</p><label><input type="checkbox" checked={clearData} onChange={event => setClearData(event.target.checked)} />{t('同时清除扩展数据（无法恢复）')}</label><footer><button type="button" disabled={busy} onClick={() => setRemoving(null)}>{t('取消')}</button><button type="button" disabled={busy} onClick={() => void run({ action: 'remove', id: removing.id, clearData }).then(result => { if (result) setRemoving(null) })}>{t('移除')}</button></footer></div> })()
          : view === 'import' ? <><div className="hbs-extension-scroll">{(data.candidates ?? []).filter(item => `${item.name} ${item.source}`.toLowerCase().includes(query.toLowerCase())).map(item => <label key={item.id} className="hbs-extension-import-row"><input type="checkbox" disabled={busy} checked={selected.includes(item.id)} onChange={event => setSelected(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))} /><ExtensionIcon extension={item} /><span><strong>{item.name}</strong><small>{item.source} · {item.version}{item.installed ? ` · ${t('已安装')}` : ''}</small></span></label>)}{!data.candidates?.length && <p className="hbs-browser-library-empty">{t(busy ? '正在查找扩展…' : '未找到可导入的扩展')}</p>}</div><footer><button type="button" disabled={busy || !selected.length} onClick={() => void run({ action: 'install', candidateIds: selected }).then(result => { if (result) { setView('manage'); setSelected([]) } })}>{t('安装选中的扩展')}</button></footer></>
            : <div className="hbs-extension-scroll">{items.map(extension => <div className="hbs-extension-item" key={extension.id}>
              <div className="hbs-extension-row"><ExtensionIcon extension={extension} /><button type="button" className="hbs-extension-name" title={extension.name} disabled={view === 'list' && (!extension.enabled || extension.actionEnabled === false)} onClick={event => view === 'list' ? activate(extension, trigger.current ?? event.currentTarget) : setDetails(details === extension.id ? null : extension.id)}>{extension.name}</button>
                {view === 'list' ? <button type="button" className="hbs-extension-icon-button" aria-label={`${extension.name} · ${t('固定到工具栏')}`} aria-pressed={extension.pinned} title={t('固定到工具栏')} disabled={busy} onClick={() => void run({ action: 'configure', id: extension.id, pinned: !extension.pinned })}><Pin size={14} fill={extension.pinned ? 'currentColor' : 'none'} aria-hidden="true" /></button> : toggle(extension, 'enabled', '启用扩展')}
                <button type="button" className="hbs-extension-icon-button" aria-label={`${extension.name} · ${t('扩展详情')}`} aria-expanded={details === extension.id} onClick={() => { setView('manage'); setDetails(details === extension.id ? null : extension.id) }}><MoreHorizontal size={16} aria-hidden="true" /></button>
              </div>
              {extension.error && <p className="hbs-browser-download-error" role="status">{extension.error}</p>}
              {view === 'manage' && details === extension.id && <div className="hbs-extension-details"><small>{extension.version} · {extension.source}</small><div className="hbs-extension-options">{extension.options && <button type="button" disabled={busy || !extension.enabled} onClick={() => { close(); void run({ action: 'options', id: extension.id }) }}>{t('扩展选项')}</button>}<button type="button" disabled={busy || !extension.enabled} onClick={() => void run({ action: 'reload', id: extension.id })}>{t('重新加载')}</button><button type="button" disabled={busy} onClick={() => { setRemoving(extension); setClearData(false) }}>{t('移除')}</button></div><label>{t('允许访问本地文件')}{toggle(extension, 'allowFileAccess', '允许访问本地文件')}</label>{extension.requestsUserScripts && <label>{t('允许用户脚本')}{toggle(extension, 'allowUserScripts', '允许用户脚本')}</label>}<details><summary>{t('权限与站点')}</summary><p>{extension.permissions.join(' · ') || t('无额外权限')}</p><p>{extension.sites.includes('<all_urls>') ? t('所有网站') : extension.sites.join('\n')}</p></details></div>}
            </div>)}{!items.length && <p className="hbs-browser-library-empty">{t(query ? '没有匹配的扩展' : '尚未安装扩展')}</p>}</div>}
        {view === 'list' && <footer><button type="button" onClick={() => { setView('manage'); setQuery('') }}><FolderOpen size={14} aria-hidden="true" />{t('管理扩展')}</button></footer>}
      </AnchoredPopup>}
    </div>
  </>
}
